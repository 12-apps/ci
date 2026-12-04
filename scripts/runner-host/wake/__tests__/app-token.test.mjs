import { strict as assert } from "node:assert";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { test } from "node:test";
import { appJwt, makeAppToken } from "../app-token.mjs";

// The scaler's token from a GitHub App, so its requests spend the
// installation's allowance and not a person's (2026-12-04: the personal
// token's 5,000 ran out at 23:24 UTC and every scaler answered 403).

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" });
const REPO = "acme/app";
const HOUR = 3600_000;

/** A GitHub that sells installation tokens, each valid an hour from `clock`. */
function fakeApp(clock, { installationStatus = 200 } = {}) {
  const calls = [];
  let sold = 0;
  const fetchFn = async (url, init) => {
    const path = url.replace("https://api.github.com", "");
    const jwt = init.headers.Authorization.replace("Bearer ", "");
    calls.push({ path, method: init.method, jwt });
    if (path === `/repos/${REPO}/installation`) {
      return installationStatus === 200
        ? Response.json({ id: 42 })
        : Response.json({ message: "Not Found" }, { status: installationStatus });
    }
    if (path === "/app/installations/42/access_tokens" && init.method === "POST") {
      sold++;
      return Response.json({ token: `ghs_${sold}`, expires_at: new Date(clock.now + HOUR).toISOString() }, { status: 201 });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  return { calls, fetchFn };
}

test("the JWT is RS256, signed by the App's key, issued by the App, valid under ten minutes", () => {
  const now = Date.UTC(2026, 11, 4, 23, 0, 0);
  const [h, p, sig] = appJwt(6066134, PEM, now).split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url")), { alg: "RS256", typ: "JWT" });
  const claims = JSON.parse(Buffer.from(p, "base64url"));
  assert.equal(claims.iss, "6066134");
  assert.ok(claims.iat < now / 1000 && claims.exp - claims.iat <= 600);
  assert.ok(verify("RSA-SHA256", Buffer.from(`${h}.${p}`), createPublicKey(PEM), Buffer.from(sig, "base64url")));
});

test("one token is bought, kept for the hour, and bought again five minutes before it expires", async () => {
  const clock = { now: Date.UTC(2026, 11, 4, 23, 0, 0) };
  const { calls, fetchFn } = fakeApp(clock);
  const token = makeAppToken({ appId: 1, repo: REPO, key: async () => PEM, fetchFn, now: () => clock.now });
  assert.equal(await token(), "ghs_1");
  clock.now += 50 * 60_000;
  assert.equal(await token(), "ghs_1", "kept while more than five minutes are left");
  clock.now += 6 * 60_000;
  assert.equal(await token(), "ghs_2", "renewed inside the last five minutes");
  assert.deepEqual(calls.map((c) => c.path), [
    `/repos/${REPO}/installation`, "/app/installations/42/access_tokens", "/app/installations/42/access_tokens",
  ], "the installation is looked up once per container");
});

test("a burst of deliveries in a cold container buys one token, not one each", async () => {
  const clock = { now: Date.UTC(2026, 11, 4, 23, 0, 0) };
  const { calls, fetchFn } = fakeApp(clock);
  let reads = 0;
  const token = makeAppToken({ appId: 1, repo: REPO, key: async () => (reads++, PEM), fetchFn, now: () => clock.now });
  const tokens = await Promise.all(Array.from({ length: 20 }, () => token()));
  assert.deepEqual(new Set(tokens), new Set(["ghs_1"]));
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
  assert.equal(reads, 1, "the key is read from SSM once");
});

test("an App that is not installed fails loudly, and the next call tries again", async () => {
  const clock = { now: Date.UTC(2026, 11, 4, 23, 0, 0) };
  const { calls, fetchFn } = fakeApp(clock, { installationStatus: 404 });
  const token = makeAppToken({ appId: 1, repo: REPO, key: async () => PEM, fetchFn, now: () => clock.now });
  await assert.rejects(token(), /GitHub App 1: 404 on GET \/repos\/acme\/app\/installation: Not Found/);
  await assert.rejects(token());
  assert.equal(calls.length, 2, "a failure is not kept");
});
