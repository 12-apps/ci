// The scaler's GitHub credential when it is a GitHub App (APP_ID set).
//
// A personal access token's hourly allowance is 5,000 requests, whatever plan
// the organisation is on. An installation token of an App installed on an
// organisation in a GitHub Enterprise Cloud enterprise gets 15,000 an hour of
// its own, apart from every person's tokens, so the scaler stops sharing (and
// emptying) the allowance of the person whose PAT it held.
//
// The App's private key (PEM) lives in an SSM SecureString; the caller reads it.
// From it this mints a 9-minute RS256 JWT and exchanges it for an installation
// token, which GitHub issues for one hour. The token is kept and reused until
// five minutes before it expires, so a container that lives for hours mints a
// new one about once an hour.
import { createSign } from "node:crypto";

const b64url = (v) => Buffer.from(v).toString("base64url");

/** A GitHub App JWT (RS256), valid from a minute ago for nine minutes. */
export function appJwt(appId, key, nowSeconds) {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: String(appId) }));
  const signature = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(key).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

/**
 * @param {object} cfg
 * @param {string} cfg.appId
 * @param {string} cfg.installationId
 * @param {() => string | Promise<string>} cfg.key the App's private key, PEM
 * @returns {() => Promise<string>} the current installation token
 */
export function makeAppToken({ appId, installationId, key, fetchFn = fetch, now = () => Date.now() }) {
  let cached; // { token, expiresAt (ms) }
  return async function token() {
    if (cached && cached.expiresAt - now() > 5 * 60_000) return cached.token;
    const jwt = appJwt(appId, await key(), Math.floor(now() / 1000));
    const res = await fetchFn(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    });
    if (!res.ok) throw new Error(`GitHub ${res.status} minting the App's installation token: ${await res.text()}`);
    const body = await res.json();
    cached = { token: body.token, expiresAt: Date.parse(body.expires_at) };
    return cached.token;
  };
}
