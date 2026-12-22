// The two alerts that are not read from a record: a balance under the owner's floor, and the daily summary. `notify flush` runs
// them, at most once per day each. A balance that could not be read raises nothing: unknown is not zero.

import { defaultStable } from "../chains.js";
import { readOverview } from "../overview/read.js";
import { readReport } from "../report/data.js";
import { selectedEvents } from "./config.js";
import { event } from "./events.js";
import { post } from "./index.js";

const day = (now) => new Date(now).toISOString().slice(0, 10);

export function lowBalances(view, floors, now = Date.now()) {
  const out = [];
  const low = (chain, what, symbol, balance, floor) => {
    if (balance === null || balance === undefined || floor === undefined) return;
    const n = Number(balance);
    if (Number.isFinite(n) && n < floor) out.push(event({ id: `low:${chain}:${what}:${day(now)}`, type: "low_balance", data: { chain, what, symbol, balance, floor } }));
  };
  for (const c of view.chains ?? []) {
    const floor = floors[c.chain];
    if (!floor || c.status !== "read") continue;
    low(c.chain, "gas", c.native?.symbol, c.native?.amount, floor.gas);
    const stable = defaultStable(c.chain);
    const held = (c.stablecoins ?? []).find((t) => t.symbol === stable.symbol);
    low(c.chain, "stablecoin", stable.symbol, held?.amount, floor.stable);
  }
  return out;
}

export async function runChecks(config, { now = Date.now(), overview = readOverview } = {}) {
  const picked = new Set(selectedEvents(config));
  const events = [];
  const notes = [];
  if (picked.has("low_balance")) {
    for (const chain of Object.keys(config.floors)) {
      try {
        events.push(...lowBalances(await overview({ chain }), config.floors, now));
      } catch {
        notes.push(`the ${chain} balances could not be read`);
      }
    }
  }
  if (picked.has("daily_summary")) {
    try {
      const r = await readReport({ since: now - 86_400_000, now, balances: false });
      events.push(event({ id: `daily:${day(now)}`, type: "daily_summary", data: { day: day(now), spends: r.actions.length, refusals: r.refusals.total, open_items: r.open_items.length } }));
    } catch {
      notes.push("the daily summary could not be made");
    }
  }
  const added = await post(events);
  return { added: added.length, notes };
}
