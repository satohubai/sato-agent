// `swap --min-out <n>`: the price bound of a limit or stop order, checked on the quote that is about to be signed. The number is in
// the bought asset. The least the swap can pay out (what its transaction enforces) must not be under it.

import { Refused, UsageError } from "../errors.js";

export function assertMinOut(display, minOut) {
  if (!/^\d{1,18}(\.\d{1,18})?$/.test(String(minOut)) || !(Number(minOut) > 0)) throw new UsageError("--min-out is a number above 0, in the asset bought");
  const floors = [display.buy.minimum, display.buy.minimum_in_transaction].filter((x) => x !== null && x !== undefined).map(Number);
  const least = floors.length ? Math.min(...floors) : NaN;
  if (least >= Number(minOut)) return;
  throw new Refused([{
    rule: "price_bound",
    message: `this swap could pay as little as ${Number.isFinite(least) ? least : "an unknown amount of"} ${display.buy.asset}, under the ${minOut} asked for, so nothing was signed`,
    limit: String(minOut),
    observed: Number.isFinite(least) ? String(least) : null,
  }]);
}
