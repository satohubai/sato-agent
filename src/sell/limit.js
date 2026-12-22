// A small limit on requests that bring no money: one with no payment (it gets the price), and a payment that is refused (each one
// that reaches the facilitator can cost the seller a credit there and adds a line to the ledger). Counted per remote address and in
// all, in one-minute windows, in memory only. Behind a tunnel or a proxy every buyer has the same address.

export const DEFAULT_PER_MINUTE = 30;
/** The limit over all addresses together, as a multiple of the one for each address. */
export const ALL_ADDRESSES = 4;
const WINDOW_MS = 60_000;

export function createLimiter({ perMinute = DEFAULT_PER_MINUTE, now = Date.now } = {}) {
  let started = now();
  let byAddress = new Map();
  let all = 0;
  const roll = () => {
    if (now() - started < WINDOW_MS) return;
    started = now();
    byAddress = new Map(); // nothing is kept past its window, so memory stays bounded by the limit over all
    all = 0;
  };
  return {
    /** Count one. Null when the address, or everyone together, has used the minute up; else a function that takes the count back. */
    take(address) {
      roll();
      const used = byAddress.get(address) ?? 0;
      if (used >= perMinute || all >= perMinute * ALL_ADDRESSES) return null;
      byAddress.set(address, used + 1);
      all += 1;
      const window = started;
      return () => {
        if (window !== started) return;
        byAddress.set(address, byAddress.get(address) - 1);
        all -= 1;
      };
    },
    /** Seconds until the next window. */
    retryAfter: () => Math.max(1, Math.ceil((started + WINDOW_MS - now()) / 1000)),
  };
}
