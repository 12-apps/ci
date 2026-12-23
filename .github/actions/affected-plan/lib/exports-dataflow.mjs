/**
 * Which of a file's exports can SEE a name it imported?
 *
 * The selector is symbol-precise at hop one — it knows which exported symbols
 * of the changed file actually moved. At hop two it stopped: an importer that
 * bound any changed name had ALL of its exports marked changed. On a five-hop
 * chain that is four rounds of over-approximation compounding, and it is why a
 * one-symbol edit to a payments hub selected 79 unit test files when the
 * honest answer was 32-71 depending on where the edit landed.
 *
 * This asks the narrower question at EVERY hop: given the imported names that
 * carry a change, which top-level declarations reference them, and which of
 * those are exported? Taint flows along references only. `export { X } from
 * "./y"` needs no special case — it is a reference to ./y's X and nothing else,
 * which is exactly the barrel behaviour wanted.
 *
 * ## Everything it cannot bracket widens
 *
 * This is a NARROWING analysis, and the failure direction of a narrowing is a
 * green lane that ran nothing. So every uncertainty answers `"*"`:
 *
 *   - a file with a top-level statement that is neither an import nor a
 *     declaration — module side effects can touch anything;
 *   - `export * from` in a step file (bracketed calls). Elsewhere a star line
 *     is no declaration: the selector carries the target's changed names
 *     through it itself (select.mjs, FUT-5471);
 *   - a file the graph reached BY NAME in which no export can be found, which
 *     means the bracketing failed rather than that the file exports nothing.
 *
 * That last one is the case worth naming. An empty answer reads as "nothing
 * here can see the change" and silently cuts a real chain — a narrowing
 * produced by a parse failure, indistinguishable from one that is earned. It
 * is the same shape as reading an import out of a string literal (#73): both
 * are green, both are wrong, and only one of them is loud.
 */
import { regexLiteralEnd, stripComments } from "./modules.mjs";

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A top-level declaration: name, exported-ness, and the identifiers it uses. */
const DECL =
  /^(export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(function\s*\*|const\s+enum(?=\s)|(?:function|const|let|var|class|type|interface|enum|namespace|module)(?=\s))\s*([A-Za-z_$][\w$]*)/;
const REEXPORT = /^export\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/;
const EXPORT_STAR = /^export\s+(?:type\s+)?\*\s+from\s*["']([^"']+)["']/;
const IMPORT_LINE = /^(?:import|export)\b.*\bfrom\s*["'][^"']+["']|^import\s*["'][^"']+["']/;
/**
 * One whole import or export-from statement, ending at its specifier. Any other
 * statement opening with `import` or `export` is a form this bracketing does
 * not know, or two statements on one line: dropped in silence, its exports
 * would read as "cannot see the change" (FUT-4987).
 */
const FROM_STATEMENT =
  /^(?:import\b(?:[^"']*\bfrom)?|export\s+(?:type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)\s*from)\s*["'][^"']+["']\s*(?:(?:with|assert)\s*\{[^}]*\})?\s*;*\s*$/;
/** An import that ends at its `;` with another import after it on the line. */
const LEADING_IMPORT = /^import\b(?:[^"']*\bfrom)?\s*["'][^"']+["']\s*;+\s*(?=import\b)/;
const isFromStatement = (statement) => {
  let rest = statement;
  while (LEADING_IMPORT.test(rest)) rest = rest.replace(LEADING_IMPORT, "");
  return FROM_STATEMENT.test(rest);
};
/** `const { a, b: c } = …` / `const [a, b] = …` — a declaration binding several names. */
const DESTRUCTURE = /^(export\s+)?(?:const|let|var)\s*([{[])/;

/**
 * The names a one-line destructuring pattern binds — `{ a, b: c, d = 1,
 * ...e }` binds a, c, d and e — or null when the pattern cannot be read here
 * (it spans lines, or nests), which the caller turns into a widening.
 */
function destructuredNames(line, open) {
  const close = open === "{" ? "}" : "]";
  const start = line.indexOf(open);
  const end = line.indexOf(close, start);
  if (end < 0) return null;
  const inner = line.slice(start + 1, end);
  if (/[{[]/.test(inner)) return null;
  const names = inner
    .split(",")
    .map((part) => part.trim().replace(/^\.\.\./, "").replace(/\s*=.*$/, ""))
    .filter(Boolean)
    .map((part) => (part.includes(":") ? part.split(":")[1].trim() : part));
  return names.length > 0 && names.every((n) => /^[A-Za-z_$][\w$]*$/.test(n)) ? names : null;
}

/** Does this top-level line open a statement of its own? */
const startsStatement = (line, callRe) =>
  DECL.test(line) || DESTRUCTURE.test(line) || EXPORT_DEFAULT.test(line) || /^(import|export)\b/.test(line) || Boolean(callRe?.test(line));

/**
 * Does a statement ending in `line` continue on the next line? An operator or
 * an opening bracket at the end means the next line is its operand, even when
 * that line starts with `async function` or a callee name.
 */
const continues = (line) => /(=>|[=(,[{:?&|+\-*%<!])$/.test(line);

/** Every name a declaration binds: one, or a destructuring pattern's list. */
export const boundOf = (d) => d.names ?? [d.name];

/**
 * The names an importer can bind for the hot declarations of `decls`: each
 * hot export's own names, plus every alias a local `export { a as b }` gives a
 * hot name (a declaration or an imported binding). Without the alias, a
 * change reaching `a` stopped at this file while importers bound `b`.
 */
export function exportedNames(decls, hot) {
  const out = new Set();
  for (const d of decls) if ((d.exported || d.call) && hot.has(d.name)) boundOf(d).forEach((n) => out.add(n));
  for (const [orig, alias] of decls.exportList ?? []) if (hot.has(orig)) out.add(alias);
  return out;
}

/** `export default <expression>` — an anonymous export named `default`. */
const EXPORT_DEFAULT = /^export\s+default\b/;

/** A local `export { a, b }` with no `from` — names already declared above. */
const LOCAL_EXPORT_LIST = /^export\s*\{([^}]*)\}\s*;?$/;
/** `export type { T };` — erased, so it exports nothing a test can observe. */
const LOCAL_TYPE_LIST = /^export\s+type\s*\{[^}]*\}\s*;?$/;

/**
 * Bracket a file into top-level declarations, or null when it cannot be
 * bracketed safely (see the module docblock).
 *
 * `calls` names callees whose top-level CALL is a declaration of its own
 * rather than a side effect — a Gherkin step file is a list of
 * `Given("…", …)` statements, and each one is a unit a scenario binds. Such a
 * statement is bracketed as `{ name: "<callee>@<n>", call: true }`, never
 * exported; with no `calls` nothing changes.
 *
 * @param {string} source
 * @param {{calls?: string[]}} [options]
 * @returns {{name: string, exported: boolean, refs: Set<string>, text: string, call?: boolean}[] | null}
 *   `text` is the declaration's own source, comments stripped — what a caller
 *   searching for a pattern needs to say WHICH declaration holds it.
 */
export function declarationsOf(source, { calls = [] } = {}) {
  const callRe = calls.length > 0 ? new RegExp(`^(${calls.map(escapeRegExp).join("|")})\\s*\\(`) : null;
  let callCount = 0;
  const lines = stripComments(source).split(/\r?\n/);
  const decls = [];
  // `export { a, b as c }` with no `from`: each local name and the name it is
  // exported AS. An alias is the only name an importer can bind, so every
  // answer below reports it beside the local (FUT-5471 review, B1).
  const exportList = [];
  const listExport = (inner) => {
    for (const spec of inner.split(",").map((x) => x.trim()).filter(Boolean)) {
      const [orig, alias = orig] = spec.replace(/^type\s+/, "").split(/\s+as\s+/).map((x) => x.trim());
      exportList.push([orig, alias]);
    }
  };
  // `export { a as b } from "./y"`: one declaration per name it hands on.
  const listReexport = (statement) => {
    const re = REEXPORT.exec(statement);
    for (const spec of (re?.[1] ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
      const [orig, alias] = spec.split(/\s+as\s+/).map((x) => x.trim());
      decls.push({ name: alias ?? orig, exported: true, refs: new Set([`${re[2]}#${orig}`]), text: statement });
    }
    return re !== null;
  };
  let pendingText = "";
  let current = null;
  let depth = 0;
  let pendingImport = false;
  let previousLine = "";

  let lastLine = "";
  for (const raw of lines) {
    const line = raw.trim();
    if (line) lastLine = previousLine;
    previousLine = line || previousLine;
    const opens = (raw.match(/[{([]/g) ?? []).length;
    const closes = (raw.match(/[})\]]/g) ?? []).length;

    // A multi-line `import {` clause: consume until its `from "…"` or its `;`.
    if (pendingImport) {
      pendingText += ` ${line}`;
      if (/\bfrom\s*["'][^"']+["']/.test(line) || line.endsWith(";")) {
        pendingImport = false;
        // A multi-line local `export {\n a as b,\n};` is an export list, not an import.
        const list = LOCAL_EXPORT_LIST.exec(pendingText.trim());
        if (list) listExport(list[1]);
        else if (!isFromStatement(pendingText.trim()) && !LOCAL_TYPE_LIST.test(pendingText.trim())) return null;
        else listReexport(pendingText.trim());
      }
      depth = Math.max(0, depth + opens - closes);
      continue;
    }

    // A statement written without its `;` is closed by the next one: two
    // semicolon-less step calls must stay two declarations, not one.
    if (depth === 0 && current && startsStatement(line, callRe) && !continues(lastLine)) current = null;

    if (depth === 0 && !current) {
      // Before the import-clause check, which would otherwise swallow it: an
      // `export const { a, b } = …` starts with `export` and has no `from`,
      // and consumed as an import its names silently vanish from the file.
      const destructure = DESTRUCTURE.exec(line);
      if (destructure) {
        const names = destructuredNames(line, destructure[2]);
        if (names === null) return null;
        current = { name: names[0], names, exported: Boolean(destructure[1]), refs: new Set(), text: "" };
        decls.push(current);
      }
      const opensImportClause =
        !destructure &&
        /^(import|export)\b/.test(line) &&
        !/\bfrom\s*["'][^"']+["']/.test(line) &&
        // `import "./x";` is whole: read as a clause, it swallowed the next line.
        !isFromStatement(line) &&
        !LOCAL_TYPE_LIST.test(line) &&
        !DECL.test(line) &&
        !EXPORT_DEFAULT.test(line) &&
        !LOCAL_EXPORT_LIST.test(line);
      if (opensImportClause) {
        pendingImport = true;
        pendingText = line;
        depth = Math.max(0, depth + opens - closes);
        continue;
      }
      // Both re-export forms are matched BEFORE the generic import line, which
      // would otherwise swallow them: `export … from "…"` satisfies it too. An
      // `export * from` consumed as an import is the dangerous direction — the
      // file then looks bracketable and its forwarded names silently vanish.
      const fromLine = !destructure && !DECL.test(line) && !EXPORT_DEFAULT.test(line) && IMPORT_LINE.test(line);
      if (fromLine && !isFromStatement(line)) return null;
      if (fromLine && listReexport(line)) continue;
      // `export * from` binds no local name and runs no code here, so it is no
      // declaration (FUT-5471). The names it forwards are not in this file;
      // the selector carries a change through a star line by the TARGET's
      // changed names (select.mjs), never through this bracketing, so a file
      // holding one still brackets its other declarations. A step file
      // (bracketed calls) keeps refusing: a star line there loads definitions
      // that bracketing cannot see.
      if (EXPORT_STAR.test(line)) {
        if (callRe) return null;
        continue;
      }

      if (fromLine) {
        depth = Math.max(0, depth + opens - closes);
        continue;
      }

      if (LOCAL_TYPE_LIST.test(line)) continue;
      const local = LOCAL_EXPORT_LIST.exec(line);
      if (local) {
        listExport(local[1]);
        continue;
      }

      const m = destructure ? null : DECL.exec(line);
      const call = !m && !destructure && callRe ? callRe.exec(line) : null;
      // `const createTodo = When("…", fn)` — playwright-bdd's re-usable step:
      // a step definition that also binds a name.
      const bound = m && callRe ? callRe.exec(line.slice(line.indexOf("=") + 1).trim()) : null;
      if (destructure) {
        // bracketed above
      } else if (bound && /^(?:export\s+)?(?:const|let|var)\s/.test(line)) {
        const name = `${bound[1]}@${callCount++}`;
        current = { name, names: [name, m[3]], exported: Boolean(m[1]), call: true, refs: new Set(), text: "" };
      } else if (m) current = { name: m[3], exported: Boolean(m[1]), refs: new Set(), text: "" };
      // Read as an import clause, `export default { … }` used to vanish.
      else if (EXPORT_DEFAULT.test(line)) current = { name: "default", exported: true, refs: new Set(), text: "" };
      else if (call) current = { name: `${call[1]}@${callCount++}`, exported: false, call: true, refs: new Set(), text: "" };
      // A continuation of a multi-line type union or a chained call never opens
      // a top-level statement; anything else at depth 0 is a side effect.
      else if (line && !/^[|&?:,.)}\]]/.test(line)) return null;
      if (current && !destructure) decls.push(current);
    }

    if (current) {
      for (const id of raw.match(/[A-Za-z_$][\w$]*/g) ?? []) current.refs.add(id);
      current.text += `${raw}\n`;
    }
    depth = Math.max(0, depth + opens - closes);
    // A declaration ends when the braces balance AND the line terminates it. A
    // multi-line union type never opens a brace, so `;` is what closes it.
    // A call statement also ends at its closing parenthesis.
    if (current && depth === 0 && (line.endsWith(";") || line.endsWith("}") || (current.call && line.endsWith(")"))))
      current = null;
  }

  // A clause that never closed swallowed the rest of the file, unless it is an
  // `export { a }` list written without its `;`.
  if (pendingImport) {
    const list = LOCAL_EXPORT_LIST.exec(pendingText.trim());
    if (!list) return null;
    listExport(list[1]);
  }

  const listed = new Set(exportList.map(([orig]) => orig));
  for (const d of decls) if (boundOf(d).some((n) => listed.has(n))) d.exported = true;
  Object.defineProperty(decls, "exportList", { value: exportList });
  // A step registered anywhere else — inside an array, a helper, a value on
  // the next line — is a definition this bracketing cannot see, and an edit to
  // it would select nothing. Such a file cannot be bracketed.
  if (callRe) {
    const inside = new RegExp(`(?<![\\w$.])(${calls.map(escapeRegExp).join("|")})\\s*\\(`);
    if (decls.some((d) => !d.call && inside.test(d.text))) return null;
  }
  return decls;
}

/**
 * The exports of `source` that can see `tainted` — the names this file bound
 * from a changed module, plus the `spec#name` form a re-export line references.
 *
 * @param {string} source
 * @param {Iterable<string>} tainted
 * @param {{calls?: string[]}} [options]  see declarationsOf
 * @returns {Set<string> | "*"}   `"*"` means "assume every export" (see docblock)
 */
export function reachableExports(source, tainted, options = {}) {
  const decls = declarationsOf(source, options);
  if (decls === null) return "*";
  // Reached by name, yet nothing exported: the bracketing failed — unless the
  // file is a list of bracketed calls (a step file), which exports nothing by
  // design and whose calls are read by the caller, not propagated.
  if (!decls.some((d) => d.exported || d.call)) return "*";
  // A hot bracketed call is reported too: it is how a step file with no hot
  // export still counts as reached. No import can name `Given@3`, so it never
  // propagates past this file.
  return exportedNames(decls, spread(decls, tainted));
}

/** Every declaration name that can see `tainted`, following references. */
export function spread(decls, tainted) {
  const hot = new Set(tainted);
  for (let pass = 0; pass <= decls.length; pass += 1) {
    let grew = false;
    for (const d of decls) {
      if (boundOf(d).every((n) => hot.has(n)) || ![...d.refs].some((ref) => hot.has(ref))) continue;
      boundOf(d).forEach((n) => hot.add(n));
      grew = true;
    }
    if (!grew) break;
  }
  return hot;
}

/**
 * Walk `text`, calling `visit(kind, start, end)` for each literal (`"str"`,
 * `'str'`, a template, a regex) and each run of code between them. Template
 * substitutions are kept inside the literal, so their text compares verbatim,
 * which can only read as "changed". The template's END is found by lexing each
 * `${…}` as code (see templateEnd): a backtick, quote or `/` inside one does
 * not close the template, and the text after the substitution stays literal.
 */
function walkLiterals(text, visit) {
  let i = 0;
  let code = 0;
  let lastSig = "";
  let lastWord = "";
  const flush = (end) => {
    if (end > code) visit("code", code, end);
  };
  while (i < text.length) {
    const c = text[i];
    let end = -1;
    if (c === "`") {
      end = templateEnd(text, i);
    } else if (c === '"' || c === "'") {
      end = i + 1;
      while (end < text.length && text[end] !== c) end += text[end] === "\\" ? 2 : 1;
      end = Math.min(end + 1, text.length);
    } else if (c === "/") {
      end = regexLiteralEnd(text, i, lastSig, lastWord);
    }
    if (end > i) {
      flush(i);
      visit("literal", i, end);
      i = end;
      code = end;
      lastSig = ")";
      lastWord = "";
      continue;
    }
    if (!/\s/.test(c)) {
      lastWord = /[\w$]/.test(c) ? (/[\w$]/.test(text[i - 1] ?? "") ? lastWord + c : c) : "";
      lastSig = c;
    }
    i += 1;
  }
  flush(text.length);
}

/**
 * The end (exclusive) of the template literal whose backtick is at `i`, or
 * `text.length` when it never closes. Each `${…}` is lexed as code up to its
 * matching `}`, counting braces: strings, line and block comments, regex
 * literals (regexLiteralEnd's operand rule, as the walker uses) and nested
 * templates (recursively) are skipped whole, so nothing inside them can close
 * the substitution or the template early.
 */
function templateEnd(text, i) {
  let j = i + 1;
  while (j < text.length) {
    const c = text[j];
    if (c === "\\") j += 2;
    else if (c === "`") return j + 1;
    else if (c === "$" && text[j + 1] === "{") j = substitutionEnd(text, j + 2);
    else j += 1;
  }
  return text.length;
}

/** The index just past the `}` closing the substitution whose code starts at `j`. */
/** An identifier character, Unicode included (`${w.éin / 2}` is one word, not `é` + `in`). */
const WORD = /[\p{ID_Continue}$\u200c\u200d]/u;

function substitutionEnd(text, j) {
  let depth = 0;
  let lastSig = "{";
  let lastWord = "";
  let property = false;
  while (j < text.length) {
    const c = text[j];
    let end = -1;
    if (c === "`") end = templateEnd(text, j);
    else if (c === '"' || c === "'") {
      end = j + 1;
      while (end < text.length && text[end] !== c) end += text[end] === "\\" ? 2 : 1;
      end = Math.min(end + 1, text.length);
    } else if (c === "/" && text[j + 1] === "/") {
      end = text.indexOf("\n", j);
      if (end === -1) return text.length;
      j = end;
      continue;
    } else if (c === "/" && text[j + 1] === "*") {
      end = text.indexOf("*/", j + 2);
      if (end === -1) return text.length;
      j = end + 2;
      continue;
    } else if (c === "/") end = regexLiteralEnd(text, j, lastSig, lastWord);
    if (end > j) {
      j = end;
      lastSig = ")";
      lastWord = "";
      continue;
    }
    if (c === "{") depth += 1;
    else if (c === "}") {
      if (depth === 0) return j + 1;
      depth -= 1;
    }
    if (!/\s/.test(c)) {
      // A word after `.` is a property, never the keyword it spells, nor one
      // its tail spells (`${w.of / 2}`, `${w.min / 2}`): decided once, at the
      // word's first character, and kept until the word ends.
      const word = WORD.test(c);
      const starts = word && !WORD.test(text[j - 1] ?? "");
      if (starts) property = prevSignificant(text, j - 1) === ".";
      lastWord = !word || property ? "" : starts ? c : lastWord + c;
      lastSig = c;
      // A postfix `++` / `--` ends an operand, so a `/` after it divides
      // (`${n-- / 2}`). Read as a regex, either shape swallows the
      // substitution's `}` and the template's closing backtick.
      if ((c === "+" || c === "-") && text[j - 1] === c && /[\w$)\]]/.test(prevSignificant(text, j - 2))) lastSig = ")";
    }
    j += 1;
  }
  return text.length;
}

/** The last non-whitespace character at or before `k`, or "" at the start. */
function prevSignificant(text, k) {
  while (k >= 0 && /\s/.test(text[k])) k -= 1;
  return k >= 0 ? text[k] : "";
}

/**
 * A declaration's text with whitespace BETWEEN tokens collapsed and every
 * literal kept byte for byte — a stripped comment or a reindent is not an
 * edit, a second space inside `"R$ 5,50"` is.
 */
export function canonical(text) {
  let out = "";
  walkLiterals(text, (kind, start, end) => {
    const part = text.slice(start, end);
    out += kind === "literal" ? part : part.replace(/[ \t\r\n]+/g, " ");
  });
  return out.trim();
}

/** The source of a call's first argument — `Given(<this>, fn)` — canonical. */
function firstArgument(text) {
  const open = text.indexOf("(");
  let depth = 0;
  let result = null;
  walkLiterals(text.slice(open + 1), (kind, start, end) => {
    if (result !== null || kind === "literal") return;
    const part = text.slice(open + 1 + start, open + 1 + end);
    for (let k = 0; k < part.length; k += 1) {
      const c = part[k];
      if ("([{".includes(c)) depth += 1;
      else if (")]}".includes(c)) depth -= 1;
      if ((c === "," && depth === 0) || depth < 0) {
        result = open + 1 + start + k;
        return;
      }
    }
  });
  return canonical(text.slice(open + 1, result ?? text.length));
}

/**
 * What a direct edit changed, declaration by declaration: the exports and
 * bracketed calls of `head` whose own text moved or that reference one that
 * did — or null when the answer cannot be narrowed (the caller widens):
 *
 * - either side cannot be bracketed, or `head` has nothing exported and no
 *   bracketed call (a bracketing that found nothing failed, it did not earn
 *   "nothing changed");
 * - a bracketed call was REMOVED, or its pattern changed — whoever spoke the
 *   old one is now bound to nothing, and no declaration of `head` can say who;
 * - two calls share a pattern, so which one moved cannot be told apart.
 *
 * A call is keyed by its first argument (the step pattern): an edit to a
 * step's body changes that step. Text is compared canonically — whitespace
 * between tokens is not behaviour, whitespace inside a literal is.
 *
 * @param {string|null} base   null for a file the diff adds
 * @param {string} head
 * @param {{calls?: string[]}} [options]
 * @returns {Set<string> | null}
 */
export function changedDeclarations(base, head, options = {}) {
  const now = declarationsOf(head, options);
  const before = base === null ? [] : declarationsOf(base, options);
  if (now === null || before === null) return null;
  if (!now.some((d) => d.exported || d.call)) return null;
  const keyOf = (d) => (d.call ? `call:${firstArgument(d.text)}` : d.name);
  const keysNow = now.map(keyOf);
  const keysBefore = before.map(keyOf);
  if (new Set(keysNow).size !== keysNow.length || new Set(keysBefore).size !== keysBefore.length) return null;
  const seen = new Set(keysNow);
  if (before.some((d) => d.call && !seen.has(keyOf(d)))) return null;
  const was = new Map(before.map((d) => [keyOf(d), canonical(d.text)]));
  const moved = now.filter((d) => was.get(keyOf(d)) !== canonical(d.text)).flatMap(boundOf);
  for (const d of before) if (!seen.has(keyOf(d))) moved.push(...boundOf(d));
  return exportedNames(now, spread(now, moved));
}

/**
 * `names` — the exports a direct edit changed — plus every export and
 * bracketed call of the same file that references one of them. An export's
 * hash covers its own body only, so `export const b = () => a()` does not move
 * when `a` does; without this, a test importing only `b` ran nothing. Null
 * bracketing widens to `"*"`.
 *
 * @param {string} head
 * @param {Set<string>} names
 * @param {{calls?: string[]}} [options]
 * @returns {Set<string> | "*"}
 */
export function withinFile(head, names, options = {}) {
  if (names.size === 0) return names;
  const decls = declarationsOf(head, options);
  if (decls === null) return "*";
  return new Set([...names, ...exportedNames(decls, spread(decls, names))]);
}
