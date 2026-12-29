import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { comparePolicy, readApk } from "../apk-policy.mjs";
import { binaryXml, dex, zip } from "./apk-builder.mjs";

// The check exists because a library adds a permission, a WebView or an HTML
// write to an app without a line of the app changing, and every build stays
// green. So each test plants one such thing in an APK that otherwise passes.

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "apk-policy.mjs");
const VIEW = "android.webkit.WebView";
const BUNDLE = "assets/index.android.bundle";

const POLICY = {
  permissions: ["android.permission.INTERNET", "${applicationId}.OWN"],
  exportedComponents: ["${applicationId}.MainActivity"],
  nativeLibraries: ["libapp.so"],
  forbiddenPackages: ["com.player.ui"],
  forbiddenClasses: { [VIEW]: { allowedMethods: { findAddress: "a static text parser" } } },
  forbiddenBundleText: ["innerHTML"],
};

const permission = (name, tag = "uses-permission") => [tag, { name }];
const MAIN = ["activity", { name: "com.shop.app.MainActivity", exported: true }];

function build({ permissions = [], components = [], classes = {}, calls = [], bundle = "var a=1", files = {}, utf8 = false, deflated = [] } = {}) {
  const manifest = ["manifest", { package: "com.shop.app", versionCode: 7 }, permission("android.permission.INTERNET"), permission("com.shop.app.OWN"), ...permissions, ["application", {}, MAIN, ...components]];
  return zip(
    {
      "AndroidManifest.xml": binaryXml(manifest, { utf8 }),
      "classes.dex": dex({ "com.shop.app.MainActivity": "android.app.Activity" }),
      "classes2.dex": dex({ "com.shop.app.Other": "java.lang.Object", ...classes }, calls),
      "lib/arm64-v8a/libapp.so": Buffer.from("elf"),
      [BUNDLE]: Buffer.from(bundle),
      ...files,
    },
    deflated,
  );
}

const problems = (apk, policy = POLICY) => comparePolicy(readApk(apk), policy).flatMap((result) => result.problems);

for (const [name, options] of [
  ["stored files and a UTF-16 manifest", {}],
  ["a UTF-8 manifest", { utf8: true }],
  ["compressed files", { deflated: ["AndroidManifest.xml", "classes2.dex", BUNDLE] }],
]) {
  test(`an APK with only what is declared passes: ${name}`, () => {
    assert.deepEqual(problems(build(options)), []);
  });
}

for (const tag of ["uses-permission", "uses-permission-sdk-23", "uses-permission-sdk-m"]) {
  test(`a permission nobody declared fails: ${tag}`, () => {
    const apk = build({ permissions: [permission("android.permission.MODIFY_AUDIO_SETTINGS", tag)] });
    assert.deepEqual(problems(apk), ["android.permission.MODIFY_AUDIO_SETTINGS is not declared"]);
  });
}

const FILTER = ["intent-filter", {}];
for (const [name, component, expected] of [
  ["exported", ["service", { name: "com.lib.S", exported: true }], ["com.lib.S is not declared"]],
  ["exported by its intent filter alone", ["receiver", { name: "com.lib.R" }, FILTER], ["com.lib.R is not declared"]],
  ["not exported, with a filter", ["receiver", { name: "com.lib.R", exported: false }, FILTER], []],
  ["not exported", ["provider", { name: "com.lib.P" }], []],
]) {
  test(`a component of a library, ${name}`, () => {
    assert.deepEqual(problems(build({ components: [component] })), expected);
  });
}

test("a native library nobody declared fails, whatever the ABI", () => {
  const apk = build({ files: { "lib/armeabi-v7a/libextra.so": Buffer.from("elf") } });
  assert.deepEqual(problems(apk), ["libextra.so is not declared"]);
});

test("a class of a forbidden package fails, and a package that only starts alike does not", () => {
  const apk = build({ classes: { "com.player.ui.View": "java.lang.Object", "com.player.uikit.Fine": "java.lang.Object" } });
  assert.deepEqual(problems(apk), ["com.player.ui: 1 class(es), com.player.ui.View the first"]);
});

test("a forbidden class extended through the APK's own classes fails for each of them", () => {
  const apk = build({ classes: { "com.lib.Late": "com.lib.Page", "com.lib.Page": VIEW } });
  assert.deepEqual(problems(apk).sort(), [`com.lib.Late extends ${VIEW}`, `com.lib.Page extends ${VIEW}`]);
});

test("a call to a forbidden class fails, and the method its policy allows is noted with the reason", () => {
  const apk = readApk(build({ calls: [[VIEW, "loadData"], [VIEW, "findAddress"], ["java.lang.String", "length"]] }));
  const [result] = comparePolicy(apk, { forbiddenClasses: POLICY.forbiddenClasses });
  assert.deepEqual(result.problems, [`${VIEW}.loadData is called`]);
  assert.deepEqual(result.notes, [`${VIEW}.findAddress is called, allowed: a static text parser`]);
});

test("a method allowed with no reason is not allowed", () => {
  const policy = { forbiddenClasses: { [VIEW]: { allowedMethods: { findAddress: "" } } } };
  assert.deepEqual(problems(build({ calls: [[VIEW, "findAddress"]] }), policy), [`${VIEW}.findAddress is called`]);
});

test("a method named like one of Object's own is not taken for an allowed one", () => {
  assert.deepEqual(problems(build({ calls: [[VIEW, "toString"]] })), [`${VIEW}.toString is called`]);
});

test("a forbidden text in the bundle fails with how often it is there", () => {
  assert.deepEqual(problems(build({ bundle: "a.innerHTML=b;c.innerHTML" })), ["innerHTML: 2 time(s)"]);
});

test("a forbidden text is found in a string Hermes keeps as UTF-16, at any offset", () => {
  const wide = Buffer.from("<b innerHTML>“preço”</b>", "utf16le");
  assert.deepEqual(problems(build({ bundle: wide })), ["innerHTML: 1 time(s)"]);
  assert.deepEqual(problems(build({ bundle: Buffer.concat([Buffer.from("x"), wide]) })), ["innerHTML: 1 time(s)"]);
});

test("a forbidden text with an accent is found in a plain bundle", () => {
  assert.deepEqual(problems(build({ bundle: "var a='não informada'" }), { forbiddenBundleText: ["não"] }), ["não: 1 time(s)"]);
});

test("a declared entry the APK does not have is a note, never a problem", () => {
  const policy = { permissions: [...POLICY.permissions, "android.permission.CAMERA"] };
  const [result] = comparePolicy(readApk(build()), policy);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.notes, ["android.permission.CAMERA is declared and not in the APK"]);
});

/** The script as a job runs it. */
function run(apk, policy) {
  const dir = mkdtempSync(path.join(tmpdir(), "apk-policy-"));
  try {
    const [apkFile, policyFile, summary] = ["app.apk", "policy.json", "summary.md"].map((name) => path.join(dir, name));
    writeFileSync(apkFile, apk);
    writeFileSync(policyFile, JSON.stringify(policy));
    writeFileSync(summary, "");
    const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, apkFile, policyFile], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: summary } });
    return { status, stdout, stderr, summary: readFileSync(summary, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the job passes on a clean APK, and its summary names what was not checked", () => {
  const { nativeLibraries: _, ...policy } = POLICY;
  const { status, summary } = run(build(), policy);
  assert.equal(status, 0);
  assert.match(summary, /\| Permissions \| ok \| 2 in the APK, 2 declared \|/);
  assert.match(summary, /Not checked, the policy has no such field: nativeLibraries/);
});

test("the job fails on a problem, and its summary names it", () => {
  const { status, summary } = run(build({ bundle: "innerHTML" }), POLICY);
  assert.equal(status, 1);
  assert.match(summary, /- JavaScript bundle: innerHTML: 1 time\(s\)/);
});

const without = (name) => {
  const files = { "AndroidManifest.xml": binaryXml(["manifest", { package: "a" }, ["application", {}]]), "classes.dex": dex({ A: "B" }), [BUNDLE]: Buffer.from("x") };
  delete files[name];
  return zip(files);
};
for (const [name, apk, policy, message] of [
  ["not an APK", Buffer.from("<html>".repeat(9)), POLICY, /not a zip/],
  ["no manifest", without("AndroidManifest.xml"), POLICY, /the APK has no AndroidManifest\.xml/],
  ["no DEX", without("classes.dex"), POLICY, /the APK has no classes\.dex/],
  ["no bundle", without(BUNDLE), POLICY, /the APK has no assets\/index\.android\.bundle/],
  ["a misspelt field", build(), { permission: [] }, /unknown field\(s\): permission/],
  ["an empty policy", build(), {}, /the policy checks nothing/],
  ["a policy that is a list", build(), [], /the policy is not an object/],
  ["a list that is not one", build(), { permissions: "INTERNET" }, /permissions is not a list of texts/],
  ["a list with an object in it", build(), { forbiddenPackages: [{ name: "com.player" }] }, /forbiddenPackages is not a list of texts/],
  ["a list with an empty text", build(), { forbiddenBundleText: [""] }, /forbiddenBundleText is not a list of texts/],
  ["classes given as a list", build(), { forbiddenClasses: [VIEW] }, /forbiddenClasses is not an object of/],
  ["classes given as a text", build(), { forbiddenClasses: VIEW }, /forbiddenClasses is not an object of/],
  ["a class with no rule object", build(), { forbiddenClasses: { [VIEW]: null } }, /forbiddenClasses is not an object of/],
  ["a package written as a pattern", build(), { forbiddenPackages: ["com.player.*"] }, /can match nothing: com\.player\.\*/],
  ["a class written as a path", build(), { forbiddenClasses: { "android/webkit/WebView": {} } }, /can match nothing: android\/webkit\/WebView/],
  ["a second DEX behind the first", build({ files: { "classes3.dex": Buffer.concat([dex({ A: "B" }), dex({ C: VIEW })]) } }), POLICY, /size is not the one it declares/],
  ["an attribute with its name taken out", build({ components: [["service", { name: "com.lib.S", "": true }]] }), POLICY, /has no name/],
]) {
  test(`what cannot be checked never passes: ${name}`, () => {
    const { status, stderr } = run(apk, policy);
    assert.equal(status, 2);
    assert.match(stderr, message);
  });
}
