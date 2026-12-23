// Hyperliquid HTTP client for the kit. Reads go to /info with no key. Writes go to
// /exchange, signed on this machine by src/perps/signer.js (its closed list decides
// what can be signed at all). Mainnet writes are on (HL_MAINNET_ENABLED, since v0.6.5); a
// build with the flag false refuses them, never reads. Every request has a timeout and names the kit
// in its user-agent (userAgent(), `sato-agent/<version>` unless SATO_AGENT_UA is set).

import { userAgent } from "../version.js";
import { Refused } from "../errors.js";
import { assertNotStoppedBeforeSending } from "../stop.js";
import { HL_MAINNET_ENABLED, HL_BUILDER_ADDRESS, goesOnWhileStopped, signAction } from "./signer.js";

export const HL_API = Object.freeze({
  mainnet: "https://api.hyperliquid.xyz",
  testnet: "https://api.hyperliquid-testnet.xyz",
});
export const HL_TIMEOUT_MS = 10_000;

/** A write that left this machine but whose answer never came back: it may have landed. Never retry blindly; check orderStatus first. */
export class HlUnknownOutcome extends Error {
  constructor(message, details = {}) {
    super(message);
    this.details = details;
  }
}

/**
 * A request Hyperliquid answered with a non-2xx status or a body that is not JSON. Nothing is known to have happened, which is not
 * proof that nothing did: for an order, `placeOrder` (run.js) asks for its status. (A write answered 2xx or 5xx whose body cannot be
 * read is an HlUnknownOutcome instead: it may have landed.)
 */
export class HlHttpError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const refuse = (rule, message, limit = null, observed = null) => new Refused([{ rule, limit, observed, message }]);

function baseUrl(network) {
  const url = HL_API[network];
  if (!url) throw refuse("hl_network_unknown", 'network must be "testnet" or "mainnet"', "testnet|mainnet", String(network));
  return url;
}

let lastNonce = 0;
/** A strictly increasing millisecond nonce for this process (Hyperliquid nonces are per signer and must not repeat). */
export function nextNonce(now = Date.now()) {
  lastNonce = Math.max(now, lastNonce + 1);
  return lastNonce;
}

const userField = (user) => {
  if (typeof user !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(user)) throw new TypeError("user must be a 0x address");
  return user.toLowerCase();
};

/**
 * A client for one network. `fetchImpl` and `timeoutMs` are for tests.
 *   const hl = hlClient({ network: "testnet" });
 *   await hl.meta();  await hl.send({ account, role: "trading", action, nonce: nextNonce() });
 */
export function hlClient({ network, fetchImpl = globalThis.fetch, timeoutMs = HL_TIMEOUT_MS } = {}) {
  const url = baseUrl(network);

  async function post(path, body, { write = false } = {}) {
    let res;
    try {
      res = await fetchImpl(`${url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": userAgent() },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      if (write) throw new HlUnknownOutcome(`Hyperliquid did not answer (${e?.name ?? "error"}); the action may have landed`, { network, nonce: body.nonce });
      throw new HlHttpError(`Hyperliquid did not answer (${e?.name ?? "error"})`, null);
    }
    let text;
    try {
      text = await res.text();
    } catch (e) {
      // The answer started but its body never arrived (timeout, reset): on a write, the action may have landed.
      if (write) throw new HlUnknownOutcome(`Hyperliquid's answer was cut off (${e?.name ?? "error"}); the action may have landed`, { network, nonce: body.nonce, status: res.status });
      throw new HlHttpError(`Hyperliquid's answer was cut off (${e?.name ?? "error"})`, res.status);
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      // The exchange answers some refusals as plain text with a 4xx/5xx; keep the words. A write answered 2xx (or 5xx) with a body
      // that is not JSON (cut short, garbled) may have landed: never read it as a refusal, check orderStatus first.
      if (write && res.ok) throw new HlUnknownOutcome(`Hyperliquid answered ${res.status} with a body that could not be read; the action may have landed`, { network, nonce: body.nonce, status: res.status });
      if (write && res.status >= 500) throw new HlUnknownOutcome(`Hyperliquid answered ${res.status}; the action may have landed`, { network, nonce: body.nonce, status: res.status });
      throw new HlHttpError(`Hyperliquid answered ${res.status}: ${text.slice(0, 300)}`, res.status);
    }
    if (!res.ok) {
      if (write && res.status >= 500) throw new HlUnknownOutcome(`Hyperliquid answered ${res.status}; the action may have landed`, { network, nonce: body.nonce, status: res.status });
      throw new HlHttpError(`Hyperliquid answered ${res.status}: ${text.slice(0, 300)}`, res.status);
    }
    return json;
  }

  const info = (body) => post("/info", body);

  return {
    network,
    url,
    info,
    meta: () => info({ type: "meta" }),
    allMids: () => info({ type: "allMids" }),
    clearinghouseState: (user) => info({ type: "clearinghouseState", user: userField(user) }),
    maxBuilderFee: (user, builder = HL_BUILDER_ADDRESS) => info({ type: "maxBuilderFee", user: userField(user), builder: userField(builder) }),
    legalCheck: (user) => info({ type: "legalCheck", user: userField(user) }),
    orderStatus: (user, oid) => info({ type: "orderStatus", user: userField(user), oid }),
    openOrders: (user) => info({ type: "openOrders", user: userField(user) }),
    userFills: (user) => info({ type: "userFills", user: userField(user) }),
    extraAgents: (user) => info({ type: "extraAgents", user: userField(user) }),
    userRole: (user) => info({ type: "userRole", user: userField(user) }),

    /** POST an already-signed body to /exchange. Mainnet is refused only in a build with HL_MAINNET_ENABLED false. */
    async exchange(body) {
      if (network === "mainnet" && !HL_MAINNET_ENABLED) throw refuse("hl_mainnet_disabled", "Hyperliquid mainnet is switched off in this kit build; nothing was sent", "testnet only", "mainnet");
      return post("/exchange", body, { write: true });
    },

    /** Sign (closed list) and send. Returns Hyperliquid's answer as given: { status: "ok"|"err", response }. */
    async send({ account, role, action, nonce, expiresAfter = null, expectedAgent = null, standIn = false, now = undefined, requestId }) {
      if (network === "mainnet" && !HL_MAINNET_ENABLED) throw refuse("hl_mainnet_disabled", "Hyperliquid mainnet is switched off in this kit build; nothing was signed", "testnet only", "mainnet");
      // `now`: the clock the caller used to choose a valid_until, so both checks read the same time (signAction validates it).
      const body = await signAction({ account, role, network, action, nonce, expiresAfter, expectedAgent, standIn, requestId, ...(now !== undefined ? { now } : {}) });
      // A close, a cancel and what `perps revoke` sends go on while the kit is stopped; anything else is not sent.
      if (!goesOnWhileStopped(action, { standIn })) assertNotStoppedBeforeSending(`The Hyperliquid ${action.type} action`, action.type === "order" ? { explorer: "`sato-agent perps orders` (it asks Hyperliquid by client order id)" } : { counted: false });
      return this.exchange(body);
    },
  };
}
