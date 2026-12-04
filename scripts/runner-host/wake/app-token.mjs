// The scaler's GitHub credential when it runs as a GitHub App: an
// installation token, minted from the App's private key and renewed before it
// expires (GitHub gives it one hour).
//
// Why: the scaler used to read a personal access token, whose 5,000 requests
// an hour are shared with every other client of that person (the agents among
// them). An installation token has the installation's own allowance, so the
// fleet neither starves nor is starved by anyone else.
//
// No SDK: the JWT is three base64url parts signed RS256 with node:crypto. The
// key is read once per container (the caller's `key()`); the installation id
// once per container; the token whenever less than `renewSeconds` of it is
// left, so a container that lives for hours mints about one an hour.
import { createPrivateKey, sign } from "node:crypto";

const b64url = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

/**
 * The App's JWT: valid 9 minutes, backdated 60 s against clock drift
 * (GitHub refuses one whose exp is more than 10 minutes ahead).
 * @param {string} appId
 * @param {string} pem the App's private key (PKCS#1 or PKCS#8)
 * @param {number} nowSeconds
 */
export function appJwt(appId, pem, nowSeconds) {
  const head = b64url({ alg: "RS256", typ: "JWT" });
  const body = b64url({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: String(appId) });
  const signature = sign("sha256", Buffer.from(`${head}.${body}`), createPrivateKey(pem)).toString("base64url");
  return `${head}.${body}.${signature}`;
}

/**
 * @param {object} cfg
 * @param {string} cfg.appId the App's numeric id
 * @param {string} cfg.repo owner/name the installation must cover
 * @param {() => string | Promise<string>} cfg.key the App's private key, PEM
 * @param {typeof fetch} [cfg.fetchFn]
 * @param {() => number} [cfg.now] milliseconds
 * @param {number} [cfg.renewSeconds] mint a new token once less than this is left
 * @returns {(() => Promise<string>) & { reset(): void }}
 */
export function makeAppToken({ appId, repo, key, fetchFn = fetch, now = Date.now, renewSeconds = 600 }) {
  if (!/^\d+$/.test(String(appId ?? ""))) throw new Error(`GitHub App id must be numeric, got '${appId}'`);
  let pem;
  let installation;
  let held; // { token, expiresAt (ms) }
  let minting;

  async function call(method, path, jwt, body) {
    const res = await fetchFn(`https://api.github.com${path}`, {
      method,
      headers: { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      const message = await res.json().then((b) => b?.message, () => undefined);
      throw new Error(`GitHub App ${appId}: ${res.status} on ${method} ${path}${message ? `: ${String(message).slice(0, 160)}` : ""}`);
    }
    return res.json();
  }

  async function mint() {
    pem ??= String(await key()).trim();
    const jwt = appJwt(appId, pem, Math.floor(now() / 1000));
    installation ??= (await call("GET", `/repos/${repo}/installation`, jwt)).id;
    // Narrowed to the one repository the scaler reads; the permissions are
    // the installation's own.
    const out = await call("POST", `/app/installations/${installation}/access_tokens`, jwt, { repositories: [repo.split("/")[1]] });
    const expiresAt = Date.parse(out.expires_at);
    held = { token: out.token, expiresAt: Number.isFinite(expiresAt) ? expiresAt : now() + 3600_000 };
    console.log(`github: minted an installation token for App ${appId}, expires ${new Date(held.expiresAt).toISOString()}`);
    return held.token;
  }

  const token = async () => {
    const left = held ? held.expiresAt - now() : -1;
    if (left > renewSeconds * 1000) return held.token;
    minting ??= mint().finally(() => { minting = undefined; });
    try {
      return await minting;
    } catch (e) {
      // A renewal that fails while the token still works keeps the token: the
      // next call tries again. Only a token that is gone fails the call.
      if (held && left > 30_000) {
        console.log(`github: could not renew the installation token (${e.message}); keeping the current one`);
        return held.token;
      }
      throw e;
    }
  };
  // A 401 means the token is no longer good (revoked, the App reinstalled):
  // forget it and the installation, and the next call mints afresh.
  token.reset = () => { held = undefined; installation = undefined; };
  return token;
}
