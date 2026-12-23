// What bin/sato-agent.js runs once a command that can change something has finished (and printed, when it succeeded).
// A refusal and an unknown outcome are read from how the command ended; everything else from the ledger (src/notify/collect.js).
// Nothing here can change the command's result: every fault is swallowed, and the whole step gets at most END_BUDGET_MS. What is
// not sent by then stays in the outbox for `notify flush`.

import { existsSync } from "node:fs";
import { Pending, Refused } from "../errors.js";
import { paths } from "../store.js";
import { event, ruleOf } from "./events.js";

export const END_BUDGET_MS = 1_500;
const LOCK_WAIT_MS = 200;

export async function afterCommand({ cmd, kind, error = null, startedAt, flags = {} }) {
  const deadline = Date.now() + END_BUDGET_MS;
  try {
    // A refusal is kept even with no channel, so `report` can show it (the ledger holds no line for one). Only in a folder with a
    // wallet: a command that was turned away before there is an agent leaves nothing behind.
    const refused = kind === "spend" && error instanceof Refused && existsSync(paths.wallet());
    const { anyChannel, gather, post, flush } = await import("./index.js");
    if (!refused && !anyChannel()) return;
    const added = await gather({ from: startedAt, waitMs: LOCK_WAIT_MS });
    const about = { cmd, chain: typeof flags.chain === "string" ? flags.chain : undefined };
    const id = `${new Date(startedAt).toISOString()}:${process.pid}`;
    if (refused) await post([event({ id: `refused:${id}`, type: "spend_refused", data: { ...about, rule: error.refusals[0]?.rule, rules: error.refusals.map(ruleOf) } })], { waitMs: LOCK_WAIT_MS });
    // An unknown outcome is normally on a ledger line already (and gathered); this covers the one that is not (a perps order).
    if (kind === "spend" && error instanceof Pending && anyChannel() && !added.some((e) => e.type === "spend_unknown")) {
      await post([event({ id: `unknown:${id}`, type: "spend_unknown", data: { ...about, what: "The outcome is not known yet. Do not send it again." } })], { waitMs: LOCK_WAIT_MS });
    }
    const left = deadline - Date.now();
    if (left > 0) await flush({ budgetMs: left, perSendMs: left, lockWaitMs: LOCK_WAIT_MS });
  } catch {
    /* losing an alert's channel changes nothing about the command or the limits */
  }
}
