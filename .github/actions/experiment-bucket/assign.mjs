// Composite-action entry point: reads the run's creation time and the
// registry from the DEFAULT branch (never the pull request's own tree, so a
// pull request cannot put itself into an experiment), then writes the outputs.
// It also reads the registry at the run's OWN commit, only to print the
// outcomes applied there: nothing in that file reaches the draw or an output.
import { appendFileSync } from "node:fs";
import { assign, outcomesOf } from "./lib/assign.mjs";

const env = process.env;
const TIMEOUT_MS = Number(env.EXPERIMENT_BUCKET_TIMEOUT_MS) || 10_000;
const api = env.GITHUB_API_URL || "https://api.github.com";
const headers = { authorization: `Bearer ${env.GH_TOKEN}`, "x-github-api-version": "2022-11-28" };

async function get(path, accept = "application/vnd.github+json") {
  try {
    // Bounded: Detect Changes gates the whole pipeline, and a hung API call
    // must cost seconds, not the job's time limit.
    const res = await fetch(`${api}${path}`, { headers: { ...headers, accept }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return { error: `HTTP ${res.status} on ${path}` };
    return { body: accept.includes("raw") ? await res.text() : await res.json() };
  } catch (e) {
    return { error: `${e.message} on ${path}` };
  }
}

const registryAt = (ref) => get(`/repos/${env.REPO}/contents/${encodeURI(env.FILE)}?ref=${encodeURIComponent(ref)}`, "application/vnd.github.raw+json");

const MAX_OWN_REGISTRY = 1_000_000; // characters

/** The outcomes in the run's own tree: {list, notes}. It never throws, and a failure is an empty list with a note. */
async function outcomesAtCommit(sha) {
  // Without a full commit the API could answer with another tree's file.
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) return { list: [], notes: ["no commit to read"] };
  const own = await registryAt(sha);
  if (own.error) return { list: [], notes: [own.error] };
  // A pull request can commit any file here, and parsing a huge one runs out of
  // memory or past the time limit, before the outputs are written.
  if (own.body.length > MAX_OWN_REGISTRY) return { list: [], notes: ["the registry is too large"] };
  try {
    return outcomesOf(JSON.parse(own.body));
  } catch {
    // Not the parser's message: it quotes the file, a pull request's own text.
    return { list: [], notes: ["the registry is not readable"] };
  }
}

// Started first and awaited last, so it runs beside the reads the draw needs.
const ownTree = outcomesAtCommit(env.GITHUB_SHA);
const notes = [];
let createdAt = env.RUN_CREATED_AT || "";
if (!createdAt) {
  const run = await get(`/repos/${env.REPO}/actions/runs/${env.RUN_ID}`);
  if (run.error) notes.push(run.error); else createdAt = run.body.created_at;
}
let registry = null;
const file = await registryAt(env.DEFAULT_BRANCH);
if (file.error) notes.push(file.error);
else {
  try { registry = JSON.parse(file.body); } catch (e) { notes.push(`registry is not JSON: ${e.message}`); }
}

let out;
try {
  out = assign({ runId: env.RUN_ID, event: env.EVENT, createdAt, registry, off: env.OFF });
} catch (e) {
  // Fail open: whatever the registry holds, the run is control.
  notes.push(`assignment failed: ${e.message}`);
  out = { digit: null, experiment: "", reason: "assignment failed", groups: {}, experiments: "" };
}
const reason = [out.reason, ...notes].join("; ");
// Appended only when a group drew the run, so the line a registry without
// groups gives, and the prefix its readers parse, stay as they were.
const drawn = Object.entries(out.groups).map(([group, answer]) => `${group}:${answer}`).join(" ");
// Only when the run's own tree has an applied outcome, and BEFORE the groups:
// readers take the groups from the end of the line, so they must stay last.
const own = await ownTree;
const outcomes = own.list.length ? ` outcomes="${own.list.join(" ")}"` : "";
const line = `ci-experiment run=${env.RUN_ID} digit=${out.digit ?? "-"} experiment=${out.experiment || "control"} reason="${reason}"${outcomes}${drawn && ` groups="${drawn}"`}`;
console.log(line);
// A plain line of its own: no warning and not in the reason, because the draw
// did not need this read.
if (own.notes.length) console.log(`experiment outcomes at this commit: ${own.notes.join("; ")}`);
// Opt-in (`annotate: 'true'`): the same line as a notice annotation, which the
// GraphQL API serves for a hundred runs in one query (CheckRun.annotations),
// so a reader learns each run's bucket without downloading one log per run.
// The workflow-command message escapes %, CR and LF.
if (env.ANNOTATE === "true") console.log(`::notice title=ci-experiment::${line.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`);
if (notes.length) console.log(`::warning title=CI experiment bucket::${notes.join("; ")} - this run is control`);
if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `experiment=${out.experiment}\ndigit=${out.digit ?? ""}\nexperiments=${out.experiments}\n`);
