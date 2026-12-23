// The simulated network's memory: play balances, nonces and past transactions, kept in the practice folder. Nothing here is real.

import { join } from "node:path";
import { home, readJson, withLockSync, writePrivate } from "../store.js";

/** What a practice wallet starts with on each chain it looks at, in whole units. */
export const PRACTICE_START = Object.freeze({ stable: "1000", native: Object.freeze({ ETH: "0.05", BNB: "0.2", POL: "100", SOL: "1" }) });
/** Fixed practice prices in USD. They are not market prices. */
export const PRACTICE_PRICES = Object.freeze({ ETH: 2500, BNB: 600, POL: 0.25, SOL: 150, BTC: 90000 });

export const stateFile = () => join(home(), "practice-chain.json");

export const loadState = () => readJson(stateFile()) ?? { evm: {}, solana: null };

/** Change the state under its own lock; a change that throws saves nothing. */
export function changeState(fn) {
  return withLockSync(
    () => {
      const state = loadState();
      const out = fn(state);
      writePrivate(stateFile(), JSON.stringify(state), { atomic: true });
      return out;
    },
    { name: "practice" },
  );
}
