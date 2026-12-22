// Exact decimal arithmetic for exchange orders: every amount is a BigInt with 18 decimal places. No floating point.

const SCALE = 10n ** 18n;
const DECIMAL = /^(\d{1,20})(?:\.(\d{1,18}))?$/;

/** A plain decimal string ("12", "0.001") as a scaled BigInt, or null: no sign, no exponent, no spaces. */
export function dec(text) {
  const m = typeof text === "string" ? DECIMAL.exec(text) : null;
  return m ? BigInt(m[1]) * SCALE + BigInt((m[2] ?? "").padEnd(18, "0")) : null;
}

/** A scaled BigInt as a plain decimal string. */
export function str(n) {
  const sign = n < 0n ? "-" : "";
  const a = n < 0n ? -n : n;
  const fraction = (a % SCALE).toString().padStart(18, "0").replace(/0+$/, "");
  return `${sign}${a / SCALE}${fraction ? `.${fraction}` : ""}`;
}

/** a × b, rounded up: a cost is never counted as less than it is. */
export const mulUp = (a, b) => (a * b + SCALE - 1n) / SCALE;
/** a ÷ b, rounded down. */
export const divDown = (a, b) => (a * SCALE) / b;
/** The largest whole number of `step` in `n`. */
export const floorTo = (n, step) => n - (n % step);
export const max = (a, b) => (a > b ? a : b);
export const min = (a, b) => (a < b ? a : b);
export const sum = (list) => list.reduce((a, b) => a + b, 0n);
