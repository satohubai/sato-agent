// Tells Sato Hub that a swap or a bridge stopped, when it stops (v0.8.0).
//
// Before, the only word of it was the note src/last-outcome.js keeps for the NEXT swap quote. An agent that gave up after one stop
// never asked again, so the stops that cost the most were the ones nobody heard about.
//
// One request, after the error is on screen: which command, the exit code, the rule ids, the chain. Never the tokens, an amount, an
// address, the error's words or anything typed. It is asked once, has a short time limit, and changes nothing about the command: its
// text and exit code are already settled. When Sato Hub takes it, the note for the next quote is deleted, so a stop is told once;
// when it does not (an outage, an older Sato Hub), a swap's note is still there to be sent the old way.

import { dropSwapOutcome, plainRuleIds } from "./last-outcome.js";
import { MCP_URL } from "./satohub.js";
import { hubHeaders } from "./version.js";

export const STOP_PATH = "/api/route/stop";
const TIMEOUT_MS = 2_000;
const CHAIN = /^[a-z0-9-]{1,24}$/;

/** An id for an error that carries none, from its kind alone: `kit_error.typeerror`. Never its message, which can hold anything. */
export function fallbackRule(err) {
  const name = String(err?.name ?? "").toLowerCase();
  return `kit_error.${/^[a-z0-9_]{1,40}$/.test(name) ? name : "error"}`;
}

/** What is sent, or null when this is not a stop to report. */
export function stopBody({ action, exit, rules, chain, toChain }) {
  if (!["swap", "bridge"].includes(action) || !Number.isInteger(exit)) return null;
  const named = (c) => { const v = String(c ?? "").toLowerCase(); return CHAIN.test(v) ? v : null; };
  return { action, exit, rules: plainRuleIds(rules), chain: named(chain), ...(action === "bridge" ? { to_chain: named(toChain) } : {}) };
}

/** Send it. True when Sato Hub took it. Never throws, never retries. deps: fetchImpl, origin, timeoutMs. */
export async function reportStop(stop, deps = {}) {
  const body = stopBody(stop);
  if (!body) return false;
  try {
    const res = await (deps.fetchImpl ?? fetch)(`${deps.origin ?? new URL(MCP_URL).origin}${STOP_PATH}`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", accept: "application/json", ...hubHeaders() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(deps.timeoutMs ?? TIMEOUT_MS),
    });
    res.body?.cancel?.().catch(() => {});
    if (res.status !== 200 && res.status !== 202 && res.status !== 204) return false;
    if (body.action === "swap") dropSwapOutcome();
    return true;
  } catch {
    return false;
  }
}
