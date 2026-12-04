// The scaler's GitHub token from a GitHub App instead of a personal token.
//
// A personal token spends its owner's hourly allowance (5,000 requests), which
// every other tool that person runs spends too: on 2026-12-04 the four scalers
// used 700 to 1,400 requests an hour and the allowance still ran out at 23:24
// UTC, after which every scaler answered 403 until the hour turned. An App
// installation has an allowance of its own (15,000 an hour on 12-apps) that
// nothing else draws on.
//
// The App's private key signs a JWT (RS256, valid at most ten minutes) that
// buys an installation token, valid for an hour. The token is kept and bought
// again five minutes before it expires, so a warm container pays one request
// an hour for it, and those requests count against the App, not the
// installation. The installation is found from the repository once per
// container (GET /repos/{repo}/installation, also a JWT request).
import { createSign } from "node:crypto";

const API = "https://api.github.com";
const HEADERS = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
/** Buy a new token this long before the kept one expires. */
const RENEW_MS = 5 * 60 * 1000;

/** An App JWT: issued a minute in the past for clock drift, valid nine minutes. */
export function appJwt(appId, key, nowMs = Date.now()) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(nowMs / 1000);
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat: now - 60, exp: now + 540, iss: String(appId) })}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(key, "base64url")}`;
}

/**
 * @param {object} cfg
 * @param {string | number} cfg.appId the App's id
 * @param {string} cfg.repo owner/name the App is installed on
 * @param {() => Promise<string>} cfg.key the App's private key (PEM)
 * @param {typeof fetch} [cfg.fetchFn]
 * @param {() => number} [cfg.now]
 * @returns {() => Promise<string>} the current installation token
 */
export function makeAppToken({ appId, repo, key, fetchFn = fetch, now = () => Date.now() }) {
  let pem;
  let installation;
  /** @type {{ token: string, expires: number } | undefined} */
  let kept;
  /** @type {Promise<string> | undefined} one purchase at a time per container */
  let buying;

  async function asApp(path, method = "GET") {
    pem ??= (await key()).trim();
    const res = await fetchFn(`${API}${path}`, { method, headers: { ...HEADERS, Authorization: `Bearer ${appJwt(appId, pem, now())}` } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`GitHub App ${appId}: ${res.status} on ${method} ${path}${body?.message ? `: ${String(body.message).slice(0, 160)}` : ""}`);
    return body;
  }

  async function buy() {
    installation ??= (await asApp(`/repos/${repo}/installation`)).id;
    const { token, expires_at: expiresAt } = await asApp(`/app/installations/${installation}/access_tokens`, "POST");
    kept = { token, expires: Date.parse(expiresAt) };
    return token;
  }

  return async function token() {
    if (kept && now() < kept.expires - RENEW_MS) return kept.token;
    buying ??= buy().finally(() => { buying = undefined; });
    return buying;
  };
}
