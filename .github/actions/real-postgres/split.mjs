#!/usr/bin/env node
/**
 * CLI for lib/split.mjs: rewrite `--plan` in place without the tests whose name ends in
 * one of `--suffixes`, and write them to `--out`. Outputs (GITHUB_OUTPUT):
 *   count            tests moved to the real-PostgreSQL job
 *   rest-count       tests left for the PGlite legs
 *   rest-shard-total legs the PGlite side asks for (0 when nothing is left)
 *
 *   node split.mjs --plan affected-plan.integration.json --suffixes .postgres.integration.test.ts \
 *     --out affected-plan.integration-postgres.json
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

import { splitPlan, suffixMatcher } from "./lib/split.mjs";

function arg(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? "" : (process.argv[at + 1] ?? "");
}

const planPath = arg("plan");
const outPath = arg("out");
if (!planPath || !outPath) {
  console.error("usage: split.mjs --plan <plan.json> --suffixes <suffix…> --out <postgres-plan.json>");
  process.exit(2);
}

try {
  const isPostgres = suffixMatcher(arg("suffixes"));
  const plan = JSON.parse(readFileSync(planPath, "utf8"));
  const { rest, postgres, moved } = splitPlan(plan, isPostgres);
  writeFileSync(planPath, `${JSON.stringify(rest, null, 2)}\n`);
  writeFileSync(outPath, `${JSON.stringify(postgres, null, 2)}\n`);
  const output = process.env.GITHUB_OUTPUT;
  if (output) {
    appendFileSync(
      output,
      [`count=${moved.length}`, `rest-count=${rest.tests.length}`, `rest-shard-total=${rest.counts.shardTotal}`, ""].join("\n"),
    );
  }
  console.error(`[real-postgres] ${moved.length} test file(s) need a real PostgreSQL; ${rest.tests.length} stay on the other legs.`);
  for (const file of moved) console.error(`[real-postgres]   ${file}`);
} catch (error) {
  console.error(`::error title=real-postgres split failed::${error.message}`);
  process.exit(1);
}
