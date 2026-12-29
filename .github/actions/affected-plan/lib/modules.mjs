/**
 * Module resolution and import extraction — the graph layer.
 *
 * Two decisions here decide whether the selection above it is sound.
 *
 * **Whole-statement type imports are not edges.** `import type { X } from
 * "./y"` is erased. Inline type bindings, however, can leave a runtime import
 * of the module even when every binding is erased (Node's TypeScript transform
 * does this). Such statements retain a conservative side-effect edge.
 *
 * **An unresolvable specifier is not silently dropped.** A bare specifier that
 * is not a known workspace package is external (`react`, a published package)
 * and genuinely cannot reach the consumer's own source, so it resolves to null
 * by design. But a RELATIVE specifier that fails to resolve means this module
 * misread the tree, and the caller is told: it counts as an unresolved edge and
 * the lane widens rather than narrowing on a graph with holes in it.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, resolve as pathResolve } from "node:path";

import { globArguments, resolveGlob } from "./globs.mjs";

/** Extensions tried, in order, when a specifier names no file extension. */
export const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/**
 * Extensions that name a NON-module asset — a stylesheet, an image, an HTML
 * entry. These are resolved exactly and may miss quietly: assets are routinely
 * generated, virtual, or served by a bundler plugin, and failing a lane over
 * one would make this unusable in a real app.
 *
 * Deliberately an allowlist. `.json` is absent because a JSON import IS a
 * module whose contents can change a test's outcome.
 */
const ASSET_EXTENSIONS = new Set([
  ".css", ".scss", ".sass", ".less", ".styl",
  ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".ico", ".bmp",
  ".html", ".htm", ".txt", ".md", ".mdx", ".csv", ".yaml", ".yml",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".mp3", ".mp4", ".webm", ".wav", ".ogg", ".wasm",
]);

/** Never walked: build output, dependencies, VCS. */
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".git",
  "coverage",
  ".features-gen",
]);

/**
 * `import`/`export … from "spec"` — captures the clause so the caller can tell
 * a type-only statement from a value one.
 *
 * Anchored on the keyword rather than on a preceding newline: matching the
 * newline puts `match.index` one line early, and every line number this module
 * reports would be off by one. Those line numbers are the only thing a human
 * can check a selection against, so they are load-bearing.
 */
const FROM_STATEMENT = /(?:^|[\n;])[ \t]*(import|export)\b([^;]*?)\bfrom\s*["']([^"']+)["']/g;
/** `import "./side-effect"` — no clause, always a value edge. */
const BARE_IMPORT = /(?:^|[\n;])[ \t]*import\s*["']([^"']+)["']/g;
/** `import("./x")` and `require("./x")` — dynamic, always a value edge. */
// The lookbehind refuses a member (`x.import`) and accepts a spread (`...import`).
const GLOB_ACCESS = /(?<![\w$]|(?<!\.\.)\.)import\s*\.\s*meta\s*\.\s*glob(?:Eager)?\b/g;
const DYNAMIC_CALL = /(?<![\w$]|(?<!\.\.)\.)\b(import|require)\s*\(/g;
// Anything beyond a single plain string argument is opaque to this parser.
// In particular, computed paths MUST produce a blind dependency, not vanish.
const LITERAL_ARGUMENT = /^\s*(["'])([^"'\\\r\n]*)\1\s*\)/;

/**
 * One scan, two views of the same source.
 *
 * `code` removes comments and keeps string, template and regex literals —
 * hand-written rather than regex-based because the cases that matter are
 * exactly the ones a regex gets wrong: `"https://x"` is not a comment, and a
 * `/* *​/` sequence inside a template literal is not a comment either.
 *
 * `masked` is `code` with every string literal's CONTENT blanked to spaces,
 * the quotes themselves left in place. Template `${…}` expressions remain
 * code; only their surrounding text is masked. It exists because import syntax is not
 * only written as code — it is also written ABOUT, inside string literals, by
 * any test that asserts on the shape of another file's source:
 *
 *   expect(chip).toContain('import("./mesa-sheet")');
 *
 * Read as code that is a dynamic import of `./mesa-sheet` from the test's own
 * directory, which does not exist, so it reports as an unresolved edge. Two
 * such lines in one file of this repo's 2,992 were enough to make every plan
 * report `full` — safe, and silently useless, which is the worst way for a
 * selector to fail. Positions are found in `masked` and specifiers read from
 * `code`, so the two must stay CHARACTER-ALIGNED: every branch below appends
 * the same number of characters to both.
 *
 * A REGEX literal is consumed whole, content blanked in `masked` like a
 * string's. Read as code, `/^"(.+)" is on the fridge's shelf$/` opens a string
 * at its apostrophe that never closes — and every comment after it survives
 * into `code`, every import after it vanishes from `masked`. A `/` starts a
 * regex where an operand is expected: at the start, after an operator or
 * opening bracket, or after a keyword such as `return` (the same rule as
 * keys.mjs's lexer).
 */
export function scan(source) {
  let out = "";
  let hidden = "";
  let i = 0;
  const n = source.length;
  let quote = null; // ' " ` when inside a string
  const templateDepth = []; // brace depth inside each open `${…}` expression
  let lastSig = "";
  let lastWord = "";

  while (i < n) {
    const c = source[i];
    const next = source[i + 1];

    if (quote) {
      if (quote === "`" && c === "$" && next === "{") {
        out += "${";
        hidden += "${";
        templateDepth.push(0);
        quote = null;
        lastSig = "{";
        lastWord = "";
        i += 2;
        continue;
      }
      out += c;
      // A newline inside a template literal is a real newline: blank it to a
      // space and every line number after it would shift.
      hidden += c === "\n" ? "\n" : c === quote ? c : " ";
      if (c === "\\") {
        out += next ?? "";
        hidden += next === undefined ? "" : next === "\n" ? "\n" : " ";
        i += 2;
        continue;
      }
      if (c === quote) {
        quote = null;
        lastSig = c;
        lastWord = "";
      }
      i += 1;
      continue;
    }

    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      out += c;
      hidden += c;
      i += 1;
      continue;
    }

    if (c === "/" && next === "/") {
      while (i < n && source[i] !== "\n") i += 1;
      continue; // the newline itself is emitted on the next pass
    }

    if (c === "/" && next === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") {
          out += "\n"; // keep line numbering intact
          hidden += "\n";
        }
        i += 1;
      }
      i += 2;
      continue;
    }

    const regexEnd = c === "/" ? regexLiteralEnd(source, i, lastSig, lastWord) : -1;
    if (regexEnd > i) {
      out += source.slice(i, regexEnd);
      hidden += `/${" ".repeat(Math.max(0, regexEnd - i - 2))}/`.slice(0, regexEnd - i);
      i = regexEnd;
      lastSig = ")";
      lastWord = "";
      continue;
    }

    // Braces in strings, comments and regex literals never reach this branch.
    // Nested templates push their own expression depth, so closing an inner
    // `${…}` resumes its text without losing the outer expression's braces.
    if (templateDepth.length > 0) {
      if (c === "{") templateDepth[templateDepth.length - 1] += 1;
      else if (c === "}") {
        if (templateDepth[templateDepth.length - 1] === 0) {
          templateDepth.pop();
          quote = "`";
        } else templateDepth[templateDepth.length - 1] -= 1;
      }
    }

    out += c;
    hidden += c;
    if (!/\s/.test(c)) {
      lastWord = /[\w$]/.test(c) ? (/[\w$]/.test(source[i - 1] ?? "") ? lastWord + c : c) : "";
      lastSig = c;
    }
    i += 1;
  }
  return { code: out, masked: hidden };
}

/** Keywords after which a `/` opens a regex literal rather than dividing. */
const REGEX_AFTER = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await"]);

/** Does the rest of the line from `from` end outside every string literal? */
function endsOutsideString(text, from) {
  let quote = null;
  for (let k = from; k < text.length && text[k] !== "\n"; k += 1) {
    const c = text[k];
    if (c === "\\") k += 1;
    else if (quote === null && (c === '"' || c === "'" || c === "`")) quote = c;
    else if (c === quote) quote = null;
  }
  return quote === null || quote === "`";
}

/**
 * The end (flags included) of the regex literal a `/` at `i` opens, or -1 when
 * it opens none. `lastSig`/`lastWord` are the last significant character and
 * word before it. A `/` is a regex only where an operand is expected — never
 * after `<` or as `/>` after `}` (JSX: `</b>`, `<Icon size={16} />`) — and
 * only when closed on its line.
 *
 * Even then the two readings are weighed by what they leave behind: the line
 * after a real regex closes every string it opens, while reading `/> <a
 * href="/x">` as a regex swallows half a string and leaves the rest of the
 * line — and every string after it — inside out. So a candidate is declined
 * when the rest of its line only makes sense read as a division. Declining is
 * the behaviour before regex literals were recognised at all.
 */
export function regexLiteralEnd(text, i, lastSig, lastWord) {
  const operand = lastSig === "" || "(,=:[!&|?{};+-*%>~^".includes(lastSig) || REGEX_AFTER.has(lastWord);
  if (!operand || (lastSig === "}" && text[i + 1] === ">")) return -1;
  let j = i + 1;
  let inClass = false;
  while (j < text.length && text[j] !== "\n" && (inClass || text[j] !== "/")) {
    if (text[j] === "\\") j += 1;
    else if (text[j] === "[") inClass = true;
    else if (text[j] === "]") inClass = false;
    j += 1;
  }
  if (text[j] !== "/") return -1;
  j += 1;
  while (j < text.length && /[a-z]/i.test(text[j])) j += 1;
  if (!endsOutsideString(text, j) && endsOutsideString(text, i + 1)) return -1;
  return j;
}

/** Comments removed, literals intact. */
export const stripComments = (source) => scan(source).code;

/** Line number (1-based) of `index` within `source`. */
const lineAt = (source, index) => source.slice(0, index).split("\n").length;

/**
 * Only a whole-statement `import type`/`export type` is certainly erased.
 * Inline-only clauses can retain module evaluation after their bindings go.
 */
export function isTypeOnlyClause(clause) {
  return /^type(?:\s+(?=[A-Za-z_$])|\s*(?=[{*]))/.test(clause.trim());
}

/**
 * The named bindings a clause pulls in, plus whether it takes everything.
 *
 * `wildcard` is true for `import * as ns`, `export * from`, a default import,
 * or a bare side-effect import — cases where naming individual symbols would
 * understate what the importer can observe. The selector treats a wildcard as
 * "depends on every export", which is the widening (safe) direction.
 */
export function bindingsOf(clause) {
  const text = clause.trim();
  if (/\*/.test(text)) return { names: [], wildcard: true };
  const braces = text.match(/\{([\s\S]*)\}/);
  const beforeBrace = braces ? text.slice(0, text.indexOf("{")) : text;
  const hasDefault = /[A-Za-z0-9_$]/.test(beforeBrace.replace(/^(import|export)\s*/, "").replace(/,/g, "").trim());
  if (!braces) return { names: [], wildcard: hasDefault };
  const bindings = braces[1]
    .split(",")
    .map((n) => n.trim())
    .filter((n) => n && !/^type\s+(?!as(?:\s|$))/.test(n))
    .map((n) => {
      const [name, local = name] = n.split(/\s+as\s+/).map((part) => part.trim());
      return [name, local];
    });
  return { names: bindings.map(([name]) => name), bindings, wildcard: hasDefault || bindings.length === 0 };
}

/**
 * `value` with every string in it copied out of the text it was cut from.
 *
 * A substring a regex match or a `split` hands back is not a copy: the engine
 * keeps it as a view of the WHOLE string it came from, so one import record
 * kept in the graph kept its file's entire source alive, twice (the raw text
 * and the comment-stripped one). Over a consumer's 30,000 graph files that was
 * 440 MB held from the first graph to the end of the plan, for a few dozen
 * characters per record. Joining a string to another and cutting it back out
 * leaves a view of that short joined string instead, so the file's text is
 * free once its imports are read. The values are the same, character for
 * character.
 */
const owned = (value) => {
  if (typeof value === "string") return ` ${value}`.slice(1);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) value[i] = owned(value[i]);
  } else if (value && typeof value === "object") {
    for (const key of Object.keys(value)) value[key] = owned(value[key]);
  }
  return value;
};

/**
 * Every import statement in one file's source.
 *
 * @returns {{spec:string, typeOnly:boolean, wildcard:boolean, names:string[], line:number, text:string}[]}
 */
export function parseImports(rawSource) {
  // Comments are stripped FIRST. A docblock that explains a dynamic
  // `import("./x")` is prose, not an edge, and following it fabricated an
  // unresolvable dependency that forced whole lanes to the full suite.
  // `stripComments` preserves newlines, so reported line numbers still point
  // at the real line in the real file.
  const { code: source, masked } = scan(rawSource);
  const lines = rawSource.split("\n");
  const out = [];
  const push = (spec, clause, index, forceValue = false) => {
    const line = lineAt(source, index);
    const typeOnly = forceValue ? false : isTypeOnlyClause(clause);
    const { names, wildcard, bindings = [] } = forceValue ? { names: [], wildcard: true } : bindingsOf(clause);
    out.push({ spec, typeOnly, wildcard, names, bindings, clause, line, position: index, text: (lines[line - 1] ?? "").trim() });
  };
  /**
   * Match `re` where it is CODE, and read the specifier from the code.
   *
   * `masked` decides which occurrences are real — a blanked literal cannot
   * still contain the word `import` — and `source` supplies the value, because
   * in `masked` the specifier itself is spaces. The two are character-aligned
   * by construction, so one index means the same place in both. Masking can
   * only delete characters, never introduce an `import` keyword, so an index
   * present in `masked` and absent from `source` contributes nothing.
   */
  const inCode = (re) => {
    const real = new Set();
    for (const m of masked.matchAll(re)) real.add(m.index);
    return [...source.matchAll(re)].filter((m) => real.has(m.index));
  };
  for (const m of inCode(FROM_STATEMENT)) {
    push(m[3], m[2], m.index + m[0].indexOf(m[1]));
    const record = out[out.length - 1];
    record.statement = m[0].slice(m[0].indexOf(m[1]));
    record.start = m.index + m[0].indexOf(m[1]);
    record.end = record.start + record.statement.length;
  }
  for (const m of inCode(BARE_IMPORT)) {
    const start = m.index + m[0].indexOf("import");
    push(m[1], "", start, true);
    const record = out[out.length - 1];
    record.statement = m[0].slice(m[0].indexOf("import"));
    record.start = start;
    record.end = start + record.statement.length;
  }
  for (const m of inCode(DYNAMIC_CALL)) {
    const literal = LITERAL_ARGUMENT.exec(source.slice(m.index + m[0].length));
    push(literal ? literal[2] : `<computed ${m[1]}>`, "", m.index, true);
    out[out.length - 1].dynamic = true;
    if (!literal) {
      out[out.length - 1].unbounded = true;
      // The argument's own text, comments and whitespace dropped — what a
      // `declaredImports` entry must name exactly (FUT-4564).
      out[out.length - 1].expression = callArgument(source, m.index + m[0].length);
    }
    else if (m[1] === "import") {
      Object.assign(out[out.length - 1], deferringCall(masked, m.index));
      const reads = dynamicReads(masked, m.index, m.index + m[0].length + literal[0].length);
      if (reads) out[out.length - 1].reads = reads;
    }
  }
  for (const m of inCode(GLOB_ACCESS)) {
    const glob = m[0].endsWith("glob") ? globArguments(source.slice(m.index + m[0].length)) : null;
    push("<import.meta.glob>", "", m.index, true);
    Object.assign(out[out.length - 1], { dynamic: true, glob: glob ?? true, unbounded: !glob });
  }
  return out.sort((a, b) => a.position - b.position).map(({ position, ...record }) => owned(record));
}

/**
 * The call a dynamic `import()` is deferred inside, when it is written as the
 * body of an arrow function passed straight to that call:
 *
 *   const ConfigHoursPage = lazyRoute(() => import("./hours").then(…));
 *   const Drawer = lazyRoute(async () => ({ default: (await import("./x")).X }));
 *
 * gives `{ wrapper: "lazyRoute", binding: "ConfigHoursPage" }`. The import runs
 * when the arrow runs, not when this module loads, so a caller that knows what
 * the wrapper does (select.mjs, `deferredCalls`) may treat the edge as deferred.
 * Anything else — `foo(import("./x"))`, which loads eagerly, an import not
 * inside a call, a wrapper this scan cannot read — answers nothing, and the
 * edge stays an ordinary value edge. Read from `masked`, so neither a string
 * nor a comment can open or close a parenthesis.
 */
function deferringCall(masked, index) {
  // Walk out through the enclosing parentheses — `(await import(…))` and
  // `({ default: … })` sit between the import and the call — until one opens
  // an argument list whose first argument is an arrow function.
  let depth = 0;
  let open = -1;
  let levels = 0;
  for (let i = index - 1; i >= 0 && index - i < 2000; i -= 1) {
    const ch = masked[i];
    if (ch === ")") depth += 1;
    else if (ch === "(") {
      if (depth > 0) {
        depth -= 1;
        continue;
      }
      if (/^\s*(?:async\s*)?(?:\([^()]*\)|[\w$]+)\s*=>/.test(masked.slice(i + 1, index))) {
        open = i;
        break;
      }
      if ((levels += 1) > 4) return {};
    }
  }
  if (open === -1) return {};
  const before = masked.slice(0, open);
  const wrapper = /([\w$]+)\s*$/.exec(before)?.[1];
  if (!wrapper) return {};
  const binding = /(?:const|let|var)\s+([\w$]+)\s*=\s*[\w$]+\s*$/.exec(before)?.[1];
  return { wrapper, ...(binding ? { binding } : {}) };
}

/** `const { a, b: c } = await import(…)` — the pattern, up to the call. */
const AWAITED_PATTERN = /(?:^|[^\w$.])(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*await\s*$/;
/** `.then(({ a }) => …)` straight after the call. */
const THEN_PATTERN = /^\s*\.\s*then\s*\(\s*(?:async\s*)?\(\s*\{([^{}]*)\}\s*\)\s*=>/;

/**
 * The names a destructuring pattern takes from an object — `a, b: c, d = 1`
 * takes a, b and d — or null when it takes anything this cannot name: a rest
 * element, a computed or quoted key, a nested pattern, `default`.
 */
function patternKeys(text) {
  const names = [];
  for (const part of text.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const m = /^([A-Za-z_$][\w$]*)\s*(?::\s*[A-Za-z_$][\w$]*\s*)?(?:=[^=>][^]*)?$/.exec(entry);
    if (!m || m[1] === "default") return null;
    names.push(m[1]);
  }
  return names.length > 0 ? names : null;
}

/**
 * The names a literal dynamic `import()` reads from the module it loads, when
 * the call is written as one of three plain shapes (FUT-5471):
 *
 *   const { a, b: c } = await import("./x");
 *   (await import("./x")).a
 *   import("./x").then(({ a }) => …)
 *
 * Anything else — the namespace kept in a binding, a rest element, `default`,
 * a statement with no `;` after the call (ASI may join the next line to it) —
 * answers null: the call may read any export. Read from `masked`, so a quoted
 * key is blank and refused. The record stays a wildcard either way; only the
 * selector, which knows what `reads` means, narrows with it.
 */
function dynamicReads(masked, start, end) {
  const before = masked.slice(Math.max(0, start - 400), start);
  const after = masked.slice(end, end + 400);
  let m = AWAITED_PATTERN.exec(before);
  if (m && /^\s*;/.test(after)) return patternKeys(m[1]);
  const group = /\(\s*await\s*$/.exec(before);
  if (group) {
    // A grouping paren, never a call's: `f(await import("./x")).a` reads what
    // f returned, and f was handed the whole module.
    const lead = before.slice(0, group.index).trimEnd();
    const word = /[\w$]+$/.exec(lead)?.[0];
    // `reg.delete(` / `x.new(` is a method named like a keyword: a call.
    const member = word ? /\.\s*$/.test(lead.slice(0, -word.length)) : false;
    const call = word ? member || !REGEX_AFTER.has(word) : /[)\]`.]$/.test(lead);
    m = call ? null : /^\s*\)\s*\??\.\s*([A-Za-z_$][\w$]*)/.exec(after);
    return m && m[1] !== "default" ? [m[1]] : null;
  }
  m = THEN_PATTERN.exec(after);
  return m ? patternKeys(m[1]) : null;
}

/** The sources TypeScript accepts for an import written with the emitted extension. */
const SOURCES_OF = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };

/**
 * Resolve a repo-relative path that may omit its extension, name a folder, or
 * carry the emitted extension of a TypeScript source (`./build.js` for
 * `build.ts`). The last is tried when nothing else is on disk (FUT-9417).
 */
export function resolveFile(repoRoot, candidate) {
  const abs = join(repoRoot, candidate);
  if (existsSync(abs) && statSync(abs).isFile()) return candidate;
  for (const ext of EXTENSIONS) if (existsSync(abs + ext)) return candidate + ext;
  for (const ext of EXTENSIONS) {
    const index = join(abs, `index${ext}`);
    if (existsSync(index)) return relative(repoRoot, index);
  }
  const emitted = candidate.slice(candidate.lastIndexOf("."));
  const stem = candidate.slice(0, -emitted.length);
  const source = (SOURCES_OF[emitted] ?? []).find((ext) => existsSync(join(repoRoot, stem + ext)));
  return source ? stem + source : null;
}

/**
 * Workspace packages by name, with their `exports` map — so `@repo/x/sub`
 * resolves the way the bundler resolves it rather than by guessing a path.
 */
export function loadPackages(repoRoot, workspaceDirs) {
  const byName = new Map();
  for (const dir of workspaceDirs) {
    const manifest = join(repoRoot, dir, "package.json");
    if (!existsSync(manifest)) continue;
    try {
      const pkg = JSON.parse(readFileSync(manifest, "utf8"));
      if (pkg.name) byName.set(pkg.name, { dir, exports: pkg.exports ?? {} });
    } catch {
      /* an unreadable manifest contributes no package; callers widen */
    }
  }
  return byName;
}

/** Follow a package `exports` entry (string or conditions object) to a path. */
function exportTarget(entry) {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object") return entry.import ?? entry.default ?? null;
  return null;
}

/**
 * Resolve one specifier from one file.
 *
 * @returns {{file:string|null, external:boolean}} `external` distinguishes "a
 *   published package, correctly not followed" from "a path this module failed
 *   to resolve", which the caller must treat as a hole in the graph.
 */
export function resolveSpecifier(repoRoot, rawSpec, fromFile, options = {}) {
  const { packages = new Map(), aliases = [] } = options;

  // Vite-style virtual modules and query suffixes (`./x.svg?react`, `?raw`,
  // `?worker`). The query selects a TRANSFORM, not a different module, so it
  // is stripped before resolution.
  if (/^(virtual:|\0)/.test(rawSpec)) return { file: null, external: true };
  const spec = rawSpec.replace(/[?#].*$/, "");
  if (!spec) return { file: null, external: true };

  // A specifier naming a non-JS extension is an ASSET — a stylesheet, an SVG,
  // an HTML entry. It is resolved exactly (no extension guessing) so a changed
  // asset still reaches its importers, but a miss is not treated as a hole in
  // the graph: assets are routinely generated, virtual, or served by a plugin,
  // and failing the whole lane over one would make this unusable in any real
  // app. A missing JS module, by contrast, is a genuine hole — see buildGraph.
  // Asset detection is an ALLOWLIST, and the extension comes from the
  // BASENAME. Both halves were learned the same painful way — each mistake
  // silently DROPPED edges, which narrows a lane, the one direction this
  // module must never fail in:
  //
  //   `./surface`          a dot in the `./` prefix is not an extension
  //   `../routes.generated`  `.generated` is part of the NAME, not a file type
  //
  // So anything whose extension is not a known asset is resolved as a module,
  // extension-guessing included; if that fails it is reported unresolved and
  // the caller widens. Only a recognised asset may miss quietly.
  const basename = spec.slice(spec.lastIndexOf("/") + 1);
  const dot = basename.lastIndexOf(".");
  const extension = dot > 0 ? basename.slice(dot).toLowerCase() : "";
  const isAsset = ASSET_EXTENSIONS.has(extension);
  if (isAsset && spec.startsWith(".")) {
    const target = normalize(join(dirname(fromFile), spec));
    return { file: existsSync(join(repoRoot, target)) ? target : null, external: false, asset: true };
  }
  if (isAsset) return { file: null, external: true, asset: true };

  if (spec.startsWith(".")) {
    const target = normalize(join(dirname(fromFile), spec));
    // resolveFile first so `./routes.generated` finds `routes.generated.ts`;
    // then the exact path, for a real `./data.json`.
    const resolved = resolveFile(repoRoot, target);
    if (resolved) return { file: resolved, external: false };
    return { file: existsSync(join(repoRoot, target)) ? target : null, external: false };
  }

  for (const { prefix, replacement } of aliases) {
    // Prefix match on a path boundary, matching bundler alias semantics: "@"
    // matches "@" and "@/x" but never "@repo/x", which is a different package.
    if (spec === prefix || spec.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`)) {
      const rest = spec.slice(prefix.length).replace(/^\//, "");
      const target = normalize(join(replacement, rest));
      return { file: resolveFile(repoRoot, target), external: false };
    }
  }

  for (const [name, pkg] of packages) {
    if (spec !== name && !spec.startsWith(`${name}/`)) continue;
    const sub = spec === name ? "." : `./${spec.slice(name.length + 1)}`;
    const declared = exportTarget(pkg.exports[sub]);

    // Candidates in order of authority: what `exports` declares, then the
    // source tree. The fallback is not a guess — a workspace package commonly
    // publishes from `dist/`, and in a test run nothing has built it, which is
    // why consumers alias these to source in their vitest config. Resolving
    // only what `exports` names would leave the graph full of holes on exactly
    // the packages a monorepo cares most about.
    const candidates = [
      declared && normalize(join(pkg.dir, declared)),
      sub === "." ? join(pkg.dir, "src", "index") : normalize(join(pkg.dir, "src", sub.slice(2))),
      sub === "." ? join(pkg.dir, "index") : normalize(join(pkg.dir, sub.slice(2))),
    ].filter(Boolean);
    for (const candidate of candidates) {
      const resolved = resolveFile(repoRoot, candidate);
      if (resolved) return { file: resolved, external: false };
    }
    return { file: null, external: false };
  }

  // Not relative, not aliased, not a workspace package: a published dependency.
  // It cannot import the consumer's own source, so not following it is correct.
  return { file: null, external: true };
}

/** Every source file under `roots`, repo-relative. */
export function listSourceFiles(repoRoot, roots) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(join(repoRoot, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const rel = join(dir, entry.name);
      if (entry.isDirectory()) walk(rel);
      else if (EXTENSIONS.includes(entry.name.slice(entry.name.lastIndexOf(".")))) out.push(rel);
    }
  };
  for (const root of roots) {
    // A root may name one FILE — a runner config at the repo root, say — which
    // readdirSync would refuse and the walk would silently skip.
    if (EXTENSIONS.includes(root.slice(root.lastIndexOf(".")))) {
      try {
        if (statSync(join(repoRoot, root)).isFile()) out.push(root);
      } catch {
        // absent: nothing to list
      }
      continue;
    }
    walk(root);
  }
  return out;
}

/**
 * The text of a call's argument list, from just after its `(` to the matching
 * `)`, with comments removed and whitespace collapsed. `null` past 400
 * characters or with no closing paren: such a call is never declarable.
 */
export function callArgument(source, from) {
  let depth = 1;
  let i = from;
  for (; i < source.length && i - from < 400; i++) {
    const c = source[i];
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) break;
  }
  if (depth !== 0) return null;
  return source.slice(from, i).replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * `lanes.<lane>.declaredImports` (FUT-4564): a computed `import()`/`require()`
 * the parser cannot follow, declared by the consumer to load exactly the
 * listed files. Without one, a computed import is a blind dependency and every
 * test reaching its file is unhashable — never skippable.
 *
 * A declaration is EXPLICIT and NARROW: one file, one call site (its line AND
 * its argument text, comments and whitespace dropped), and the exact repo
 * paths it may load. It never covers another computed import, even in the same
 * file: each needs its own entry. `checkDeclaredImports` refuses a declaration
 * that no longer matches its call site (the line moved, the argument changed)
 * or names a target that does not exist, so a stale declaration fails the plan
 * instead of silently answering for code it never saw.
 *
 * An entry may instead name `external: "<package>"` (no `targets`): the call
 * loads only files of that INSTALLED package (a published package's own lazy
 * chunks, which the clean checkout does not have). It adds no edge and leaves
 * nothing blind; the package's bytes are an input through the lockfile. So it
 * is refused unless the lane's skip-green globals cover the repository's
 * lockfile, and unless the package is a dependency (any kind) of the declaring
 * file's own workspace `package.json`.
 *
 * @typedef {{ file: string, line: number, expression: string, targets?: string[], external?: string, terminal?: boolean }} DeclaredImport
 */
const PACKAGE_NAME = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/;
const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lockb", "bun.lock"];

/** The nearest `package.json` above `file` (repo-relative), parsed; null at the root without one. */
function workspaceManifest(repoRoot, file) {
  let dir = dirname(file);
  for (;;) {
    try {
      return { path: dir === "." ? "package.json" : `${dir}/package.json`, json: JSON.parse(readFileSync(join(repoRoot, dir, "package.json"), "utf8")) };
    } catch {
      if (dir === "." || dir === "" || dir === "/") return null;
      dir = dirname(dir);
    }
  }
}

function externalProblems(repoRoot, d, at, globals) {
  const problems = [];
  if (!PACKAGE_NAME.test(d.external)) problems.push(`${at}: external ${JSON.stringify(d.external)} is not a package name`);
  const lockfile = LOCKFILES.find((f) => existsSync(join(repoRoot, f)));
  if (!lockfile) problems.push(`${at}: external needs a lockfile at the repository root, whose bytes stand for the package's`);
  else if (!globals.some((re) => re.test(lockfile))) {
    problems.push(`${at}: external ${d.external} is unsound here — the lane's skipGreen.globals do not cover ${lockfile}, so a bump of the package would not move any hash`);
  }
  const manifest = workspaceManifest(repoRoot, d.file);
  const deps = manifest ? ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((k) => Object.keys(manifest.json[k] ?? {})) : [];
  if (!deps.includes(d.external)) {
    problems.push(`${at}: ${d.external} is not a dependency of ${manifest ? manifest.path : "any package.json"} — an external call site must load a package its own workspace declares`);
  }
  return problems;
}
const declarationKey = (file, line, expression) => JSON.stringify([file, line, expression]);

export function checkDeclaredImports(repoRoot, declarations, { globals = [] } = {}) {
  if (declarations === undefined) return [];
  const problems = [];
  if (!Array.isArray(declarations)) return ["declaredImports must be an array"];
  const keys = new Set();
  declarations.forEach((d, i) => {
    const at = `declaredImports[${i}]`;
    const hasTargets = Array.isArray(d?.targets) && d.targets.length > 0 && d.targets.every((t) => typeof t === "string");
    const hasExternal = typeof d?.external === "string";
    if (!d || typeof d.file !== "string" || !Number.isInteger(d.line) || typeof d.expression !== "string"
      || hasTargets === hasExternal || (d.targets !== undefined && !hasTargets)) {
      problems.push(`${at}: needs { file, line, expression } and exactly one of targets: [...] or external: "<package>"`);
      return;
    }
    const key = declarationKey(d.file, d.line, d.expression);
    if (keys.has(key)) problems.push(`${at}: declares ${d.file}:${d.line} twice`);
    keys.add(key);
    let source;
    try {
      source = readFileSync(join(repoRoot, d.file), "utf8");
    } catch {
      problems.push(`${at}: ${d.file} cannot be read`);
      return;
    }
    const calls = parseImports(source).filter((imp) => imp.unbounded && !imp.glob);
    if (!calls.some((imp) => imp.line === d.line && imp.expression === d.expression)) {
      const here = calls.map((imp) => `${imp.line}: ${imp.expression}`).join("; ") || "none";
      problems.push(`${at}: no computed import \`${d.expression}\` at ${d.file}:${d.line} (computed imports there: ${here}) — move the declaration with the call, or remove it`);
    }
    if (hasExternal) problems.push(...externalProblems(repoRoot, d, at, globals));
    for (const target of d.targets ?? []) {
      try {
        readFileSync(join(repoRoot, target));
      } catch {
        problems.push(`${at}: target ${target} does not exist`);
      }
    }
  });
  return problems;
}

/**
 * Build the import graph.
 *
 * @returns {{edges:Map<string,object[]>, unresolved:{file:string,spec:string,line:number}[]}}
 *   `unresolved` lists unreadable files, computed imports and internal
 *   specifiers that did not resolve. The caller must widen those owners.
 *   Resolved source targets are scanned recursively outside the initial roots;
 *   data and asset targets stay terminal dependencies.
 */
export function buildGraph(repoRoot, files, options = {}) {
  const declared = new Map(
    (Array.isArray(options.declaredImports) ? options.declaredImports : []).map((d) => [declarationKey(d.file, d.line, d.expression), d]),
  );
  const edges = new Map();
  const unresolved = [];
  const globs = [];
  // Roots discover entry points; they are not an assertion that dependencies
  // stop at their boundaries. Follow resolved source files to a fixed point.
  const pending = [...new Set(files)];
  const seen = new Set();
  for (let index = 0; index < pending.length; index += 1) {
    const file = pending[index];
    if (seen.has(file)) continue;
    seen.add(file);
    let source;
    try {
      source = readFileSync(join(repoRoot, file), "utf8");
    } catch {
      unresolved.push({ file, spec: "<unreadable>", line: 0 });
      continue;
    }
    const out = [];
    if (!EXTENSIONS.includes(file.slice(file.lastIndexOf(".")))) {
      edges.set(file, out); // data/config/asset input: a terminal dependency
      continue;
    }
    for (const imp of parseImports(source)) {
      if (imp.typeOnly) continue;
      const declaration = imp.unbounded && !imp.glob ? declared.get(declarationKey(file, imp.line, imp.expression)) : null;
      if (declaration) {
        // A declared call site loads exactly its targets (FUT-4564); an
        // external one loads only an installed package's files, which the
        // lockfile global stands for: no edge, nothing blind.
        const terminal = declaration.terminal !== false;
        for (const target of declaration.targets ?? []) {
          out.push({ ...imp, spec: target, target, declared: true, terminal });
          if (!terminal && EXTENSIONS.includes(target.slice(target.lastIndexOf("."))) && !seen.has(target)) pending.push(target);
        }
        continue;
      }
      if (imp.unbounded) {
        unresolved.push({ file, spec: imp.spec, line: imp.line, ...(imp.glob ? { glob: true } : {}) });
        continue;
      }
      if (imp.glob) {
        const resolved = resolveGlob(repoRoot, file, imp.glob);
        if (!resolved) unresolved.push({ file, spec: imp.spec, line: imp.line, glob: true });
        else {
          globs.push({ file, ...imp, matches: resolved.matches });
          // Without a built-in byte query, only source modules and JSON have
          // modeled dependency semantics here. A CSS/Vue/custom transform can
          // read further files, so its importer must remain unskippable.
          if (!imp.glob.terminal && resolved.files.some((target) =>
            !EXTENSIONS.includes(target.slice(target.lastIndexOf("."))) && !target.endsWith(".json"))) {
            unresolved.push({ file, spec: imp.spec, line: imp.line, glob: true });
          }
          for (const target of resolved.files) {
            out.push({ ...imp, target, terminal: imp.glob.terminal });
            if (!imp.glob.terminal && EXTENSIONS.includes(target.slice(target.lastIndexOf("."))) && !seen.has(target)) pending.push(target);
          }
        }
        continue;
      }
      const aliases = typeof options.aliasesFor === "function" ? options.aliasesFor(file) : (options.aliases ?? []);
      const { file: target, external, asset } = resolveSpecifier(repoRoot, imp.spec, file, {
        packages: options.packages,
        aliases,
      });
      if (target) {
        out.push({ ...imp, target });
        const insideRepo = target !== ".." && !target.startsWith("../") && !target.startsWith("/");
        if (!insideRepo) {
          unresolved.push({ file, spec: imp.spec, line: imp.line });
        } else if (!asset && EXTENSIONS.includes(target.slice(target.lastIndexOf(".")))) {
          if (!seen.has(target)) pending.push(target);
        }
      }
      // An unresolved ASSET is tolerated (generated, virtual, plugin-served);
      // an unresolved JS module means this walker misread the tree, and the
      // caller must widen rather than narrow against a graph with holes.
      else if (!external && !asset) unresolved.push({ file, spec: imp.spec, line: imp.line });
    }
    edges.set(file, out);
  }
  return { edges, unresolved, globs };
}

export { pathResolve };
