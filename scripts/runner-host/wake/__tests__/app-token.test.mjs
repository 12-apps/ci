import { strict as assert } from "node:assert";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { test } from "node:test";
import { appJwt, makeAppToken } from "../app-token.mjs";

// The scaler reads GitHub as an App: a JWT signed with the App's key buys an
// installation token, good for an hour. A token is minted once and reused
// until ten minutes are left, so a busy container mints about one an hour and
// never spends a delivery's time on it.

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" });
const HOUR = 3600_000;

function fakeGithub({ failMint } = {}) {
  const calls = [];
  let minted = 0;
  const state = { now: Date.parse("2026-12-04T12:00:00Z") };
  const fetchFn = async (url, init) => {
    const path = url.replace("https://api.github.com", "");
    calls.push({ path, method: init.method, auth: init.headers.Authorization, body: init.body && JSON.parse(init.body) });
    if (path === "/repos/acme/app/installation") return Response.json({ id: 77 });
    if (path === "/app/installations/77/access_tokens" && init.method === "POST") {
      if (failMint?.()) return Response.json({ message: "Bad credentials" }, { status: 401 });
      minted++;
      return Response.json({ token: `ghs_${minted}`, expires_at: new Date(state.now + HOUR).toISOString() }, { status: 201 });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  return { calls, fetchFn, state };
}

test("the JWT is RS256, signed by the App's key, issued by the App, backdated a minute and valid nine", () => {
  const jwt = appJwt("6066134", PEM, 1_000_000);
  const [head, body, sig] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(head, "base64url")), { alg: "RS256", typ: "JWT" });
  assert.deepEqual(JSON.parse(Buffer.from(body, "base64url")), { iat: 999_940, exp: 1_000_540, iss: "6066134" });
  assert.ok(verify("sha256", Buffer.from(`${head}.${body}`), createPublicKey(PEM), Buffer.from(sig, "base64url")));
});

test("a token is minted for the repository's installation, narrowed to that repository, and reused", async () => {
  const gh = fakeGithub();
  let keyReads = 0;
  const token = makeAppToken({ appId: "6066134", repo: "acme/app", key: () => { keyReads++; return PEM; }, fetchFn: gh.fetchFn, now: () => gh.state.now });
  assert.equal(await token(), "ghs_1");
  assert.equal(await token(), "ghs_1");
  gh.state.now += 49 * 60_000;
  assert.equal(await token(), "ghs_1", "fifty minutes in, the token is still used");
  assert.deepEqual(gh.calls.map((c) => `${c.method} ${c.path}`), ["GET /repos/acme/app/installation", "POST /app/installations/77/access_tokens"]);
  assert.deepEqual(gh.calls[1].body, { repositories: ["app"] });
  assert.match(gh.calls[0].auth, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.equal(keyReads, 1);
});

test("with ten minutes left a new token is minted, without looking the installation up again", async () => {
  const gh = fakeGithub();
  const token = makeAppToken({ appId: 1, repo: "acme/app", key: () => PEM, fetchFn: gh.fetchFn, now: () => gh.state.now });
  await token();
  gh.state.now += 51 * 60_000;
  assert.equal(await token(), "ghs_2");
  assert.equal(gh.calls.filter((c) => c.path.endsWith("/installation")).length, 1);
});

test("deliveries arriving together share one mint", async () => {
  const gh = fakeGithub();
  const token = makeAppToken({ appId: 1, repo: "acme/app", key: () => PEM, fetchFn: gh.fetchFn, now: () => gh.state.now });
  assert.deepEqual(await Promise.all([token(), token(), token()]), ["ghs_1", "ghs_1", "ghs_1"]);
  assert.equal(gh.calls.filter((c) => c.method === "POST").length, 1);
});

test("a failed renewal keeps a token that still works, and fails once the token is gone", async () => {
  let fail = false;
  const gh = fakeGithub({ failMint: () => fail });
  const token = makeAppToken({ appId: 1, repo: "acme/app", key: () => PEM, fetchFn: gh.fetchFn, now: () => gh.state.now });
  await token();
  fail = true;
  gh.state.now += 55 * 60_000;
  assert.equal(await token(), "ghs_1");
  gh.state.now += 5 * 60_000;
  await assert.rejects(token(), /GitHub App 1: 401 on POST \/app\/installations\/77\/access_tokens: Bad credentials/);
  fail = false;
  assert.equal(await token(), "ghs_2", "the next call tries again");
});

test("reset forgets the token and the installation", async () => {
  const gh = fakeGithub();
  const token = makeAppToken({ appId: 1, repo: "acme/app", key: () => PEM, fetchFn: gh.fetchFn, now: () => gh.state.now });
  await token();
  token.reset();
  assert.equal(await token(), "ghs_2");
  assert.equal(gh.calls.filter((c) => c.path.endsWith("/installation")).length, 2);
});

test("an App id that is not a number is refused at once", () => {
  assert.throws(() => makeAppToken({ appId: "", repo: "acme/app", key: () => PEM }), /numeric/);
  assert.throws(() => makeAppToken({ appId: "Iv1.abc", repo: "acme/app", key: () => PEM }), /numeric/);
});
