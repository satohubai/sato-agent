// "Ask me before every payment", enforced by the kit (policy `approval: "ask"`).
//
// A spend command run without --approve does NOT spend: it records the exact
// intent under a short random code and exits 5. For `send` that is the chain,
// recipient and amount. For `pay` it is the URL, method, body and header names
// (values hashed) and the price and payee the server quoted before approval
// (a higher price or another payee at pay time is refused); when the server
// would not quote, the per-transaction limit caps the price. The agent
// shows the owner the intent; when the owner says yes, the agent re-runs the
// SAME command with `--approve <code>`. The code is single-use, expires after
// APPROVAL_TTL_MS, and only matches the identical intent.
//
// Honest scope, as with the limits: the agent can type the code itself. There is
// no channel in a Grok chat that only the owner can use: everything the owner
// types and everything the kit prints passes through the agent. This stops
// mistakes and an agent that follows its rules (it cannot spend without first
// surfacing the exact intent), not a hijacked agent. Two frictions make a
// self-approval slower and easier to see, not impossible: a code works only from
// APPROVAL_MIN_WAIT_MS after it was asked for (a reflex re-run with the code the
// kit just printed stops and says why), and every use is in the ledger with how
// long after the request it came, which `status` shows the owner.

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { home, readJson, withLock, writePrivate } from "./store.js";
import { requireModules } from "./grants.js";
import { record } from "./ledger.js";
import { modulesForIntent } from "./modules.js";

export const APPROVAL_TTL_MS = 15 * 60 * 1000;
/** A code works only from this long after it was asked for. The owner's reply takes longer than this; a reflex re-run does not. */
export const APPROVAL_MIN_WAIT_MS = 10_000;
/** The wait in force (the test suite's preload sets it to 0; anything in this process could, which is why it is friction only). */
export const approvalTiming = { minWaitMs: APPROVAL_MIN_WAIT_MS };
const file = () => join(home(), "approvals.json");

/** Stable JSON: the same intent always serializes the same way. */
export function canonical(intent) {
  const sort = (v) => (Array.isArray(v) ? v.map(sort) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v);
  return JSON.stringify(sort(intent));
}

function prune(all, now = Date.now()) {
  for (const [id, a] of Object.entries(all)) if (a.used || now > a.expires_at) delete all[id];
  return all;
}

/**
 * `options.ledgerIntent`: what the LEDGER line shows instead of the intent itself (the approval still binds the full intent).
 * Used where the intent carries a value the ledger should hold only in short form (a referral payout address).
 * `options.bound`: a plain object stored with the approval and handed back to `consumeApproval`'s `verify`: a CEILING the owner saw
 * (a native `send --amount all` keeps a gas reserve that moves with the fee, so its intent says "all" and the units are bounded here).
 */
export async function requestApproval(intent, options = {}) {
  return withLock(
    async () => {
      const all = prune(readJson(file()) ?? {});
      const code = randomBytes(4).toString("hex");
      all[code] = { intent: canonical(intent), created_at: Date.now(), expires_at: Date.now() + APPROVAL_TTL_MS, used: false, ...(options.bound ? { bound: options.bound } : {}) };
      writePrivate(file(), JSON.stringify(all, null, 2) + "\n", { atomic: true });
      record({ kind: "approval", status: "requested", code, intent: options.ledgerIntent ?? intent, ...(options.bound ? { bound: options.bound } : {}) });
      return { code, expires_at: new Date(all[code].expires_at).toISOString() };
    },
    { name: "approvals" },
  );
}

/** The path of approvals.json when it is there and cannot be read as the kit writes it, else null. Reads only. */
export function damagedApprovals() {
  const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
  try {
    const all = readJson(file());
    return all === null || (isObject(all) && Object.values(all).every(isObject)) ? null : file();
  } catch {
    return file();
  }
}

/**
 * Every code that was asked for before now stops working: `resume` calls this, holding the "approvals" lock, so that nothing approved
 * before a stop can run after it. The intent is taken out too, so that a kit version that does not know `before_stop` refuses the code.
 */
export function voidApprovals() {
  const all = prune(readJson(file()) ?? {});
  if (!Object.keys(all).length) return;
  for (const a of Object.values(all)) Object.assign(a, { intent: "asked for before a stop", before_stop: true });
  writePrivate(file(), JSON.stringify(all, null, 2) + "\n", { atomic: true });
}

/**
 * Consume an approval for exactly this intent, or throw with the reason. An approval that carries a `bound` is used only when the caller
 * passes `verify(bound)` and it does not throw: a code with a ceiling is never spent by a command that does not check it. A refused
 * verify leaves the code unused, and so does an intent outside the modules the owner chose (src/modules.js): a code asked for before
 * the choice was narrowed is not used.
 */
export async function consumeApproval(code, intent, { verify } = {}) {
  return withLock(
    async () => {
      await requireModules(modulesForIntent(intent));
      const all = readJson(file()) ?? {};
      const a = all[code];
      if (!a) throw new Error(`approval ${code} not found (it may have been used already or expired)`);
      if (a.used) throw new Error(`approval ${code} was already used`);
      if (Date.now() > a.expires_at) throw new Error(`approval ${code} expired; ask the owner again`);
      if (a.before_stop) throw new Error(`approval ${code} was given for a run from before the kit was stopped, and a stop ends every approval given before it. Nothing was spent. Ask the owner again`);
      if (a.intent !== canonical(intent)) throw new Error(`approval ${code} was given for a different intent; ask the owner again for this one`);
      const age = Date.now() - a.created_at;
      if (age < approvalTiming.minWaitMs) {
        throw new Error(`approval ${code} was asked for ${Math.max(0, Math.floor(age / 1000))} s ago. Nothing was spent. Show the owner the intent and wait for their yes in this chat; a code works from ${Math.ceil(approvalTiming.minWaitMs / 1000)} s after it was asked. Never approve your own request.`);
      }
      if (a.bound) {
        if (typeof verify !== "function") throw new Error(`approval ${code} carries a limit this command does not check; ask the owner again`);
        verify(a.bound);
      }
      a.used = true;
      writePrivate(file(), JSON.stringify(prune(all), null, 2) + "\n", { atomic: true });
      record({ kind: "approval", status: "used", code, after_s: Math.round(age / 1000) });
    },
    { name: "approvals" },
  );
}
