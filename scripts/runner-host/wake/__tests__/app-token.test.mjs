// app-token.mjs: the JWT it signs verifies with the App's public key, and the
// installation token is reused until five minutes before it expires.
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { appJwt, makeAppToken } from "../app-token.mjs";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs1", format: "pem" });

test("the JWT is RS256, issued by the App, valid from a minute ago for nine minutes", () => {
  const jwt = appJwt(12345, pem, 1_000_000);
  const [h, p, s] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url")), { alg: "RS256", typ: "JWT" });
  assert.deepEqual(JSON.parse(Buffer.from(p, "base64url")), { iat: 999_940, exp: 1_000_540, iss: "12345" });
  assert.ok(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(s, "base64url")));
});

test("mints from the installation and reuses the token until 5 minutes before it expires", async () => {
  let clock = Date.parse("2026-12-04T12:00:00Z");
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({
      token: `ghs_${calls.length}`, expires_at: new Date(clock + 60 * 60_000).toISOString(),
    }), { status: 201 });
  };
  const token = makeAppToken({ appId: "1", installationId: "99", key: () => pem, fetchFn, now: () => clock });
  assert.equal(await token(), "ghs_1");
  assert.equal(calls[0].url, "https://api.github.com/app/installations/99/access_tokens");
  assert.equal(calls[0].init.method, "POST");
  assert.match(calls[0].init.headers.Authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  clock += 54 * 60_000;
  assert.equal(await token(), "ghs_1");
  clock += 2 * 60_000;
  assert.equal(await token(), "ghs_2");
  assert.equal(calls.length, 2);
});

test("a refused mint throws with GitHub's status", async () => {
  const fetchFn = async () => new Response("Bad credentials", { status: 401 });
  const token = makeAppToken({ appId: "1", installationId: "99", key: () => pem, fetchFn });
  await assert.rejects(token(), /GitHub 401 minting the App's installation token: Bad credentials/);
});
