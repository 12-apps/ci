#!/usr/bin/env node
/**
 * The memo `entriesForMatches` shares across the database router's calls
 * (`matchCache`) must change only how long the answer takes, never the answer.
 *
 * Measured on future-pay (integration lane, PR #4096's head): the router's
 * input pass called `entriesForMatches` once per migration — 567 of them, over
 * the same ~4,000 files and mostly the same models — and that repetition was
 * 94% of a 5m29s plan step. With the memo, the word index and the anchor
 * pre-filter the same plan took 48 s locally (from 8m38s) and wrote a
 * byte-identical document. These cases pin the "identical" half.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { entriesForMatches, fileFacts, identifierAlternation, matchCache, withAnchors } from "../lib/occurrences.mjs";

const texts = {
  "a.ts": "export function load() { return db.client.findMany({ where: { orderId: 1 } }); }\nexport const other = 1;\n",
  "b.ts": "const x = { client: true };\nexport function useIt() { return x; }\n",
  "c.ts": "export const label = 'CLIENT list';\nexport const orderIdish = 2;\n",
  "d.test.ts": "it('reads', () => db.client.findFirst());\n",
  "e.ts": "SELECT * FROM \"clients\" WHERE 1;\nexport const q = 1;\n",
  "f.ts": "export const fooBar = order_id;\n",
  "g.ts": "",
  "h.ts": "export const y = { Client: { select: 1 } };\n",
};
const files = Object.keys(texts);
const textOf = (f) => texts[f] || null;
const isTest = (f) => f.endsWith(".test.ts");

const mention = () =>
  withAnchors(
    /\.\s*client\s*\.\s*(?:findMany|findFirst)\s*\(|\bclient\s*:\s*(?:true\b|\{)|\b(?:FROM|JOIN)\s+"?clients"?(?![\w])/i,
    ["client", "client", "clients"],
  );
const specsOf = () => [
  { re: mention(), mentionRe: null },
  { re: /\b(?:orderId|order_id)\b/, mentionRe: mention() },
  { re: /\bfooBar\b/, mentionRe: null },
];

test("with or without the memo, the entries are the same, in the same order", () => {
  const plain = entriesForMatches({ files, textOf, isTest, specs: specsOf() });
  const cache = matchCache();
  const first = entriesForMatches({ files, textOf, isTest, specs: specsOf(), cache });
  const again = entriesForMatches({ files, textOf, isTest, specs: specsOf(), cache });
  assert.deepEqual(first, plain);
  assert.deepEqual(again, plain);
  assert.ok(plain.length > 0, "the fixture must select something to compare");
});

test("one memo serves calls with different specs over the same files", () => {
  const cache = matchCache();
  for (const specs of [[specsOf()[2]], specsOf(), [specsOf()[0]], [specsOf()[1]]]) {
    assert.deepEqual(entriesForMatches({ files, textOf, isTest, specs, cache }), entriesForMatches({ files, textOf, isTest, specs }));
  }
});

test("only a plain, case-sensitive identifier alternation takes the word index", () => {
  assert.deepEqual(identifierAlternation(/\b(?:orderId|order_id)\b/), ["orderId", "order_id"]);
  assert.deepEqual(identifierAlternation(/\bfooBar\b/), ["fooBar"]);
  for (const re of [/\b(?:a|b)\b/i, /\b(?:a.b)\b/, /\b(?:x|)\b/, /\bfoo\b|\bbar\b/, /foo/, /\b(?:a|b)\b/u]) {
    assert.equal(identifierAlternation(re), null, re.source);
  }
});

test("the word index agrees with the regex, `$` and Unicode included", () => {
  const tricky = { "x.ts": "const $orderId = 1; const orderIdé = 2;", "y.ts": "orderId$", "z.ts": "my_orderId" };
  const tf = (f) => tricky[f];
  const fs = Object.keys(tricky);
  const re = /\b(?:orderId)\b/;
  assert.deepEqual([...matchCache().matching(re, fs, tf)].sort(), fs.filter((f) => re.test(tricky[f])).sort());
});

test("an anchor pre-filter never drops a file the regex would match", () => {
  const re = mention();
  const fromCache = [...matchCache().matching(re, files, textOf)].sort();
  const direct = files.filter((f) => textOf(f) && re.test(textOf(f))).sort();
  assert.deepEqual(fromCache, direct);
  assert.ok(direct.includes("b.ts") && direct.includes("h.ts"), "case-insensitive anchors must still find `client:` and `Client:`");
});

test("an anchor that is not a plain identifier disables the hint instead of guessing", () => {
  const re = withAnchors(/order-items/i, ["order-items"]);
  const t = { "a.ts": "the ORDER-ITEMS table" };
  assert.deepEqual([...matchCache().matching(re, ["a.ts"], (f) => t[f])], ["a.ts"]);
});

test("a global pattern is probed statelessly, so the memo cannot depend on file order", () => {
  const re = /\bclient\b/g;
  const forward = [...matchCache().matching(re, files, textOf)].sort();
  const backward = [...matchCache().matching(re, [...files].reverse(), textOf)].sort();
  assert.deepEqual(forward, backward);
});

// FUT-9060: the router runs twice in a plan, over two lists of files that
// differ by a few. The per-file half of the memo is shared between the runs —
// a second copy of it was 850 MB on a large tree — and the per-pattern half is
// not: which files a pattern matches is an answer about ONE list.
test("two memos over one store of file facts answer as two memos with a store each", () => {
  const facts = fileFacts();
  const fewer = files.filter((f) => f !== "f.ts" && f !== "a.ts");
  const first = entriesForMatches({ files, textOf, isTest, specs: specsOf(), cache: matchCache(facts) });
  const second = entriesForMatches({ files: fewer, textOf, isTest, specs: specsOf(), cache: matchCache(facts) });
  assert.deepEqual(first, entriesForMatches({ files, textOf, isTest, specs: specsOf() }));
  assert.deepEqual(second, entriesForMatches({ files: fewer, textOf, isTest, specs: specsOf() }));
  assert.notDeepEqual(second, first, "the fixture must tell the two lists apart");
  // Every per-file fact is in the store, so none is built and held twice; the
  // second memo, over fewer files, added nothing to it.
  const sizes = () => Object.fromEntries(Object.entries(facts).map(([name, map]) => [name, map.size]));
  const held = sizes();
  assert.deepEqual(Object.keys(held).sort(), ["decls", "lowerWords", "reach", "words"]);
  for (const [name, size] of Object.entries(held)) assert.ok(size > 0, `${name} is not in the store`);
  entriesForMatches({ files: fewer, textOf, isTest, specs: specsOf(), cache: matchCache(facts) });
  assert.deepEqual(sizes(), held);
  // And the other way round: a list the store has not seen whole yet.
  const grown = fileFacts();
  entriesForMatches({ files: fewer, textOf, isTest, specs: specsOf(), cache: matchCache(grown) });
  assert.deepEqual(entriesForMatches({ files, textOf, isTest, specs: specsOf(), cache: matchCache(grown) }), first);
});

test("a second memo over the same store indexes no file again", () => {
  const facts = fileFacts();
  const re = /\b(?:fooBar|orderIdish)\b/;
  const anchored = mention();
  let reads = 0;
  const counted = (f) => {
    reads += 1;
    return textOf(f);
  };
  const one = matchCache(facts);
  assert.deepEqual([...one.matching(re, files, counted)].sort(), ["c.ts", "f.ts"]);
  one.matching(anchored, files, counted);
  const indexed = reads;
  assert.ok(indexed >= files.length, "the first memo reads every file to index it");
  reads = 0;
  const two = matchCache(facts);
  assert.deepEqual([...two.matching(re, files, counted)].sort(), ["c.ts", "f.ts"]);
  assert.equal(reads, 0, "the word index came from the store");
  // An anchored pattern reads only the files holding one of its anchor words: to test them.
  const hits = [...two.matching(anchored, files, counted)].sort();
  assert.deepEqual(hits, [...one.matching(anchored, files, textOf)].sort());
  assert.ok(reads > 0 && reads < files.length, `${reads} read(s) for ${files.length} files`);
  // Without the store the same memo starts over.
  reads = 0;
  matchCache().matching(re, files, counted);
  assert.equal(reads, files.length);
});
