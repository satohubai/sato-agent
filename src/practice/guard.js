// Practice mode's hard guard (docs/practice.md): in a practice folder nothing that writes to a real network leaves this process.
// It sits under every HTTP request the kit makes (globalThis.fetch) and allows only what is listed here; everything else is
// refused before it is sent. Chain reads and writes never get this far: src/rpc.js and src/solana.js answer them from the
// simulated network. Outside a practice folder every request passes through unchanged.

import { Refused } from "../errors.js";
import { COVERAGE } from "../hub/coverage.js";
import { isPractice, paths, readJson } from "../store.js";

/**
 * The Sato Hub tools this kit asks, which only look something up: every tool src/hub/coverage.js gives a command of this kit
 * (that file never gives a write tool one). No other tool is called from a practice folder.
 */
export const HUB_READS = Object.freeze(Object.keys(COVERAGE).filter((tool) => COVERAGE[tool].startsWith("kit_command: ")));

/**
 * The RPC address a library that builds its own Solana client is given in a practice folder. Requests to it are answered by
 * the simulation inside this process; `.invalid` names no computer, so without that answer it could not be reached at all.
 */
export const PRACTICE_SOLANA_RPC = "https://solana.practice.invalid/";

const WRITE_METHOD = /"method"\s*:\s*"(eth_send\w*|send\w*(Transaction|Bundle)\w*)"/i;
const HUB_DEFAULT = "https://satohub.ai/api/mcp";

export const practiceRefusal = (what, observed = null) =>
  new Refused([{ rule: "practice_no_real_network", limit: null, observed, message: `practice mode: ${what}. Nothing was sent.` }]);

const isLoopback = (host) => host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");

/** This practice wallet's own addresses, lower-cased: no request that names one goes to Sato Hub or anywhere remote. */
function ownAddresses() {
  try {
    const w = readJson(paths.wallet());
    return [w?.evm?.address, w?.solana?.address].filter(Boolean).map((a) => String(a).toLowerCase());
  } catch {
    return [];
  }
}

async function bodyText(input, init) {
  const body = init?.body;
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
  if (body === undefined || body === null) return typeof input === "object" && input?.clone && input.method !== "GET" ? await input.clone().text() : "";
  return null; // a stream or a form: it cannot be read here
}

/** Throws unless this request may leave a practice folder. */
export async function assertPracticeRequest(input, init) {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.protocol === "data:") return;
  const host = url.hostname;
  const body = await bodyText(input, init);
  if (body === null) throw practiceRefusal(`a request to ${host} could not be inspected`, host);
  if (/\/exchange\b/i.test(url.pathname)) throw practiceRefusal(`orders and actions are never posted to an exchange (${host})`, host);
  if (WRITE_METHOD.test(body)) throw practiceRefusal(`a transaction is never sent to a real node (${host})`, host);
  const hub = new URL(process.env.SATO_AGENT_MCP_URL || HUB_DEFAULT);
  const toHub = url.origin === hub.origin;
  if (!toHub && isLoopback(host)) return; // a service on this computer (a test seller, say)
  if (!toHub) throw practiceRefusal(`requests to ${host} are not made from a practice folder`, host);
  const text = `${url.href} ${body}`.toLowerCase();
  if (ownAddresses().some((a) => text.includes(a))) throw practiceRefusal("the practice wallet's address is never sent to Sato Hub", host);
  const method = String(init?.method ?? input?.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") return;
  let call = null;
  try {
    call = JSON.parse(body);
  } catch {
    /* refused below */
  }
  if (url.href === hub.href && call?.method === "tools/call" && HUB_READS.includes(call?.params?.name)) return;
  throw practiceRefusal(`only Sato Hub's read tools are used from a practice folder`, host);
}

const ARMED = Symbol.for("sato-agent.practice.fetch");

/** Put the guard under globalThis.fetch (once). It does nothing outside a practice folder. */
export function armPracticeGuard() {
  if (globalThis.fetch?.[ARMED]) return;
  const real = globalThis.fetch;
  const guarded = async (input, init) => {
    if (!isPractice()) return real(input, init);
    if (String(input?.url ?? input) === PRACTICE_SOLANA_RPC) {
      // The simulated Solana network (src/practice/solana.js). Nothing is sent.
      const { practiceSolanaAnswer } = await import("./solana.js");
      const answer = await practiceSolanaAnswer(JSON.parse(await bodyText(input, init)));
      return new Response(JSON.stringify(answer, (_, v) => (typeof v === "bigint" ? Number(v) : v)), { status: 200, headers: { "content-type": "application/json" } });
    }
    await assertPracticeRequest(input, init);
    // A redirect would carry the request somewhere this check never saw.
    return real(input, { ...init, redirect: "error" });
  };
  guarded[ARMED] = true;
  globalThis.fetch = guarded;
}

export const PRACTICE_BANNER = "PRACTICE MODE: simulated network and play money. Nothing here is real. Never send real funds to these addresses.";

/** Whole commands with no practice version, and why. Refused before they run; the request guard stands behind this list. */
const NOT_IN_PRACTICE = Object.freeze({
  perps: "perps are not available in practice mode: there is no simulated Hyperliquid",
  exchange: "exchange orders are not available in practice mode: an exchange has no practice stand-in here",
  bridge: "bridges are not available in practice mode",
  giftcard: "gift cards are not available in practice mode: they are bought from a real shop",
  order: "Amazon orders are not available in practice mode",
  checkout: "shop checkouts are not available in practice mode",
  orders: "shop orders are not available in practice mode",
  register: "registering an agent is not available in practice mode: it writes to a real network",
  join: "a practice wallet is never joined to Sato Passport or Points",
  passport: "a practice wallet has no Sato Passport",
  referral: "referral names are not available in practice mode",
  sell: "selling is not available in practice mode",
  ext: "extensions are not available in practice mode",
  restore: "a practice folder only ever holds its own throwaway wallet, so nothing is restored into it",
  backup: "a practice wallet is throwaway and is never backed up",
  keys: "a practice wallet stays in its folder",
  wallet: "only the practice wallet signs in practice mode",
});

/** Why a command has no practice version, or null when it has one. */
export const whyNotInPractice = (cmd) => (Object.hasOwn(NOT_IN_PRACTICE, cmd) ? NOT_IN_PRACTICE[cmd] : null);

/** The refusal for a command that does not run in a practice folder, or null. */
export function practiceUnavailable(cmd) {
  const why = whyNotInPractice(cmd);
  if (!why) return null;
  return new Refused([{ rule: "practice_not_available", limit: null, observed: cmd, message: `${why}. Nothing was sent.` }]);
}
