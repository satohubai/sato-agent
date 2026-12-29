// "The wallet does not hold that much", said before a quote is asked for (src/swap/run.js, src/bridge/run.js). It only ever adds a
// refusal: a balance that cannot be read, or that covers the amount, changes nothing, and every later check still decides.

import { unitsToText } from "./amount.js";
import { labelOf } from "./chains.js";
import { Refused } from "./errors.js";

/** This read may not hold a trade up: with no answer by then, the trade carries on without it. */
const READ_LIMIT_MS = 8_000;

/** What a simulation says when the trade would fail. An empty wallet is one of the causes, and none of these names it. */
const SIMULATION_RULE = /^(simulation_not_ok|simulation_failed|solana_swap\.sim_failed|solana_swap\.jupiter_sim_[a-z_]+)$/;

/** The balance `read()` gives in base units, or null when it fails, takes too long or is not a whole number. Never throws. */
async function held(read) {
  let timer;
  try {
    const late = new Promise((resolve) => (timer = setTimeout(resolve, READ_LIMIT_MS, null)));
    const units = await Promise.race([Promise.resolve().then(read), late]);
    return typeof units === "bigint" && units >= 0n ? units : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The refusal for a wallet that holds less than `units` of an asset, or null. Null also when the balance is not known.
 * `does` says what the trade is ("this swap sells"). Amounts are exact, so a shortfall never rounds up to look like enough.
 */
export async function shortfall({ read, units, decimals, symbol, chain, does }) {
  const have = await held(read);
  if (have === null || have >= units) return null;
  const [needs, holds] = [unitsToText(units, decimals), unitsToText(have, decimals)];
  return { rule: "insufficient_balance", limit: holds, observed: needs, message: `${does} ${needs} ${symbol}, but the wallet holds ${holds} ${symbol} on ${labelOf(chain)}; nothing was signed. If it only just arrived, try again in a few seconds` };
}

/**
 * The error to throw for a trade that failed before anything was signed. When a simulation stopped it and the wallet really holds too
 * little, the clear reason takes the simulation's place, and any other refusal stays. Otherwise the same error comes back.
 */
export async function nameShortfall(err, trade) {
  const refusals = err instanceof Refused ? err.refusals : [{ rule: err?.code }];
  if (!refusals.some((r) => SIMULATION_RULE.test(r.rule))) return err;
  const short = await shortfall(trade);
  if (!short) return err;
  return Object.assign(new Refused([short, ...refusals.filter((r) => !SIMULATION_RULE.test(r.rule))]), { cause: err });
}
