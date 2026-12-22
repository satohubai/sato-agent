// The login token of one request to the Coinbase Advanced Trade API: a JWT signed with ES256 by Node's own crypto, no library.
// Shape: docs/exchange.md. It is valid for two minutes, names one method and path, and is made anew for every request.
// It is not a transaction: what it lets the exchange do is what the request it travels with says.

import { randomBytes, sign as signBytes } from "node:crypto";

export const API_HOST = "api.coinbase.com";
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** `path` without its query. `now` in seconds and `nonce` are for tests. */
export function requestToken({ keyName, privateKey }, method, path, { now = Math.floor(Date.now() / 1000), nonce = randomBytes(16).toString("hex") } = {}) {
  const head = b64({ alg: "ES256", typ: "JWT", kid: keyName, nonce });
  const body = b64({ iss: "cdp", sub: keyName, nbf: now, exp: now + 120, uri: `${method} ${API_HOST}${path}` });
  const text = `${head}.${body}`;
  const signature = signBytes("sha256", Buffer.from(text), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${text}.${signature.toString("base64url")}`;
}
