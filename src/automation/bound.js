// `swap --min-out <n>`: the price bound of a limit or stop order, checked on the quote that is about to be signed. The number is in
// the bought asset. The least the swap can pay out (what its transaction enforces) must not be under it.

import { Refused, UsageError } from "../errors.js";

/** A very small figure turned into text reads "1e-7": it is the plain decimal "0.0000001", digit for digit. Other text is unchanged. */
function plainDecimal(text) {
  const m = /^(\d+)(?:\.(\d+))?e-([1-9]\d?)$/i.exec(text);
  if (!m) return text;
  const places = (m[2]?.length ?? 0) + Number(m[3]);
  const digits = `${m[1]}${m[2] ?? ""}`.padStart(places + 1, "0");
  return `${digits.slice(0, -places)}.${digits.slice(-places)}`;
}

export function assertMinOut(display, given) {
  const minOut = plainDecimal(String(given));
  if (!/^\d{1,18}(\.\d{1,18})?$/.test(minOut) || !(Number(minOut) > 0)) throw new UsageError("--min-out is a number above 0, in the asset bought");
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
