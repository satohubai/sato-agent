// What bin/sato-agent.js runs once a command that can change something has finished (and printed, when it succeeded).
// A refusal and an unknown outcome are read from how the command ended; everything else from the ledger (src/notify/collect.js).
// Nothing here can change the command's result: every fault is swallowed, and sending has a short time limit.

import { existsSync } from "node:fs";
import { Pending, Refused } from "../errors.js";
import { paths } from "../store.js";
import { event, ruleOf } from "./events.js";

export const END_BUDGET_MS = 4_000;
export const END_SEND_MS = 3_000;

export async function afterCommand({ cmd, kind, error = null, startedAt, flags = {} }) {
  try {
    // A refusal is kept even with no channel, so `report` can show it (the ledger holds no line for one). Only in a folder with a
    // wallet: a command that was turned away before there is an agent leaves nothing behind.
    const refused = kind === "spend" && error instanceof Refused && existsSync(paths.wallet());
    const { anyChannel, gather, post, flush } = await import("./index.js");
    if (!refused && !anyChannel()) return;
    const added = await gather({ from: startedAt });
    const about = { cmd, chain: typeof flags.chain === "string" ? flags.chain : undefined };
    const id = `${new Date(startedAt).toISOString()}:${process.pid}`;
    if (refused) await post([event({ id: `refused:${id}`, type: "spend_refused", data: { ...about, rule: error.refusals[0]?.rule, rules: error.refusals.map(ruleOf) } })]);
    // An unknown outcome is normally on a ledger line already (and gathered); this covers the one that is not (a perps order).
    if (kind === "spend" && error instanceof Pending && anyChannel() && !added.some((e) => e.type === "spend_unknown")) {
      await post([event({ id: `unknown:${id}`, type: "spend_unknown", data: { ...about, what: "The outcome is not known yet. Do not send it again." } })]);
    }
    await flush({ budgetMs: END_BUDGET_MS, perSendMs: END_SEND_MS });
  } catch {
    /* losing an alert's channel changes nothing about the command or the limits */
  }
}
