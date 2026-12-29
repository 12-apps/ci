#!/usr/bin/env node
// Compares an APK with the policy its repository commits, and fails on anything
// the policy does not declare.
//
//   node apk-policy.mjs <app.apk> <policy.json>
//
// The policy. Every field is optional, a field that is absent is not checked,
// and an unknown field is an error, so a misspelt one never passes for a check.
//
//   {
//     // CLOSED lists: whatever the APK has beyond them fails. `${applicationId}`
//     // stands for the APK's own package.
//     "permissions": ["android.permission.INTERNET", …],
//     "exportedComponents": ["${applicationId}.MainActivity", …],
//     "nativeLibraries": ["libhermesvm.so", …],
//
//     // Packages no class of the APK may belong to.
//     "forbiddenPackages": ["androidx.media3.ui", …],
//
//     // Framework classes the APK may neither extend nor call. A method that is
//     // allowed is named, with the reason: that is where a call that is not the
//     // refused use is written down.
//     "forbiddenClasses": {
//       "android.webkit.WebView": { "allowedMethods": { "findAddress": "a static text parser" } }
//     },
//
//     // Text the JavaScript bundle may not hold. A Hermes bundle keeps every
//     // property name and string, in one byte a letter or in two: both are read.
//     "forbiddenBundleText": ["dangerouslySetInnerHTML", …],
//     "bundle": "assets/index.android.bundle"   // this is the default
//   }
//
// A list entry the APK does not have is reported and never fails: a permission
// that went away is good news, and the list can then be shortened.
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { readDex, readManifest, readZip } from "./apk-files.mjs";

const PERMISSION_TAGS = new Set(["uses-permission", "uses-permission-sdk-23", "uses-permission-sdk-m"]);
const COMPONENT_TAGS = new Set(["activity", "activity-alias", "service", "receiver", "provider"]);
const FIELDS = ["permissions", "exportedComponents", "nativeLibraries", "forbiddenPackages", "forbiddenClasses", "forbiddenBundleText", "bundle"];

const sorted = (values) => [...new Set(values)].sort();

function named(node) {
  const { name } = node.attributes;
  if (typeof name !== "string" || name === "") throw new Error(`a <${node.name}> of the manifest has no readable name`);
  return name;
}

/** With no `exported`, a component is exported when it has an intent filter (Android 11 and below). */
const isExported = ({ attributes, children }) => attributes.exported ?? children.some(({ name }) => name === "intent-filter");

/** What the APK is made of, as the policy's fields speak of it. */
export function readApk(bytes, bundlePath = "assets/index.android.bundle") {
  const files = readZip(bytes);
  const names = [...files.keys()];
  const file = (name) => {
    const read = files.get(name);
    if (!read) throw new Error(`the APK has no ${name}`);
    return read();
  };
  const manifest = readManifest(file("AndroidManifest.xml"));
  const application = manifest.children.find(({ name }) => name === "application");
  if (!application) throw new Error("the manifest has no <application>");
  const dexNames = names.filter((name) => /^classes\d*\.dex$/.test(name));
  if (dexNames.length === 0) throw new Error("the APK has no classes.dex");
  const dex = dexNames.map((name) => readDex(file(name)));
  return {
    applicationId: manifest.attributes.package,
    permissions: sorted(manifest.children.filter(({ name }) => PERMISSION_TAGS.has(name)).map(named)),
    exportedComponents: sorted(application.children.filter((node) => COMPONENT_TAGS.has(node.name) && isExported(node)).map(named)),
    nativeLibraries: sorted(names.filter((name) => /^lib\/[^/]+\/[^/]+$/.test(name)).map((name) => name.split("/")[2])),
    classes: dex.flatMap(({ classes }) => classes),
    methods: dex.flatMap(({ methods }) => methods),
    bundle: () => file(bundlePath),
  };
}

function closedList(title, allowed, found, applicationId) {
  const declared = new Set(allowed.map((name) => name.replaceAll("${applicationId}", applicationId)));
  return {
    title,
    problems: found.filter((name) => !declared.has(name)).map((name) => `${name} is not declared`),
    notes: [...declared].filter((name) => !found.includes(name)).map((name) => `${name} is declared and not in the APK`),
    detail: `${found.length} in the APK, ${declared.size} declared`,
  };
}

function packages(forbidden, classes) {
  const problems = forbidden.flatMap((name) => {
    const inside = classes.filter((cls) => cls.name.startsWith(`${name}.`));
    return inside.length === 0 ? [] : [`${name}: ${inside.length} class(es), ${inside[0].name} the first`];
  });
  return { title: "Forbidden packages", problems, notes: [], detail: `${forbidden.length} package(s) looked for in ${classes.length} classes` };
}

/** The classes that extend `base`, through any number of the APK's own classes. */
function heirs(base, classes) {
  const family = new Set([base]);
  const found = [];
  for (let grew = true; grew; ) {
    grew = false;
    for (const { name, parent } of classes) {
      if (family.has(name) || !family.has(parent)) continue;
      family.add(name);
      found.push(name);
      grew = true;
    }
  }
  return found;
}

function forbiddenClasses(rules, { classes, methods }) {
  const problems = [];
  const notes = [];
  for (const [name, { allowedMethods = {} }] of Object.entries(rules)) {
    if (classes.some((cls) => cls.name === name)) problems.push(`the APK carries its own ${name}`);
    for (const heir of heirs(name, classes)) problems.push(`${heir} extends ${name}`);
    for (const method of sorted(methods.filter(({ owner }) => owner === name).map((called) => called.name))) {
      const reason = Object.hasOwn(allowedMethods, method) ? allowedMethods[method] : null;
      if (reason) notes.push(`${name}.${method} is called, allowed: ${reason}`);
      else problems.push(`${name}.${method} is called`);
    }
  }
  return { title: "Forbidden classes", problems, notes, detail: `${Object.keys(rules).length} class(es) looked for` };
}

/** How often `wanted` is in `bytes`, at any offset. */
function occurrences(bytes, wanted) {
  let count = 0;
  for (let at = bytes.indexOf(wanted); at !== -1; at = bytes.indexOf(wanted, at + wanted.length)) count += 1;
  return count;
}

function bundleText(forbidden, bundle) {
  // Hermes keeps a string with any character beyond Latin-1 as UTF-16, whole:
  // an HTML text beside "não" is kept in one byte a letter, beside "“" in two.
  const times = (text) => occurrences(bundle, Buffer.from(text, "utf8")) + occurrences(bundle, Buffer.from(text, "utf16le"));
  const problems = forbidden.flatMap((text) => {
    const count = times(text);
    return count === 0 ? [] : [`${text}: ${count} time(s)`];
  });
  return { title: "JavaScript bundle", problems, notes: [], detail: `${forbidden.length} text(s) looked for in ${bundle.length} bytes` };
}

const CHECKS = {
  permissions: (allowed, apk) => closedList("Permissions", allowed, apk.permissions, apk.applicationId),
  exportedComponents: (allowed, apk) => closedList("Exported components", allowed, apk.exportedComponents, apk.applicationId),
  nativeLibraries: (allowed, apk) => closedList("Native libraries", allowed, apk.nativeLibraries, apk.applicationId),
  forbiddenPackages: (names, apk) => packages(names, apk.classes),
  forbiddenClasses: (rules, apk) => forbiddenClasses(rules, apk),
  forbiddenBundleText: (texts, apk) => bundleText(texts, apk.bundle()),
};

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
/** `com.a.B$C`: an entry written any other way (`com/a`, `com.a.*`) would match nothing and look like a pass. */
const isJavaName = (value) => /^[\w$]+(\.[\w$]+)*$/.test(value);

function checkField(field, value) {
  if (field === "forbiddenClasses") {
    if (!isObject(value) || !Object.values(value).every((rule) => isObject(rule) && isObject(rule.allowedMethods ?? {}))) {
      throw new Error(`the policy's ${field} is not an object of { "<class>": { "allowedMethods": {…} } }`);
    }
  } else if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string" && entry !== "")) {
    throw new Error(`the policy's ${field} is not a list of texts`);
  }
  const names = { forbiddenClasses: () => Object.keys(value), forbiddenPackages: () => value }[field]?.() ?? [];
  const odd = names.filter((name) => !isJavaName(name));
  if (odd.length > 0) throw new Error(`the policy's ${field} has a name that can match nothing: ${odd.join(", ")}`);
}

/** A policy's shape, refused here rather than read as "nothing to check". */
function checkPolicy(policy) {
  if (!isObject(policy)) throw new Error("the policy is not an object");
  const unknown = Object.keys(policy).filter((field) => !FIELDS.includes(field));
  if (unknown.length > 0) throw new Error(`the policy has unknown field(s): ${unknown.join(", ")}`);
  const checked = Object.keys(CHECKS).filter((field) => field in policy);
  if (checked.length === 0) throw new Error("the policy checks nothing");
  for (const field of checked) checkField(field, policy[field]);
  return checked;
}

/** Each check the policy asks for, with its problems. */
export function comparePolicy(apk, policy) {
  return checkPolicy(policy).map((field) => CHECKS[field](policy[field], apk));
}

export function report(apk, results, unchecked) {
  const rows = results.map(({ title, problems, detail }) => `| ${title} | ${problems.length === 0 ? "ok" : `**${problems.length} problem(s)**`} | ${detail} |`);
  const list = (title, key) => {
    const lines = results.flatMap((result) => result[key].map((line) => `- ${result.title}: ${line}`));
    return lines.length === 0 ? [] : ["", `**${title}**`, "", ...lines];
  };
  return [
    `### APK policy: ${apk.applicationId}`,
    "",
    "| Check | Result | Read |",
    "|---|---|---|",
    ...rows,
    ...(unchecked.length === 0 ? [] : ["", `Not checked, the policy has no such field: ${unchecked.join(", ")}`]),
    ...list("Problems", "problems"),
    ...list("Notes", "notes"),
    "",
  ].join("\n");
}

function main([apkPath, policyPath]) {
  if (!apkPath || !policyPath) throw new Error("usage: apk-policy.mjs <app.apk> <policy.json>");
  const policy = JSON.parse(readFileSync(policyPath, "utf8"));
  const apk = readApk(readFileSync(apkPath), policy.bundle);
  const results = comparePolicy(apk, policy);
  const text = report(apk, results, Object.keys(CHECKS).filter((field) => !(field in policy)));
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  return results.some(({ problems }) => problems.length > 0) ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    // An APK that cannot be read has not passed.
    console.error(`[apk-policy] ${error.message}`);
    process.exitCode = 2;
  }
}
