// How a command answers: its text, or with --json its fields. bin/sato-agent.js calls `begin` once, before it runs a command.

import { roundUsd } from "../amount.js";
import { clean } from "../text.js";

/** The options as typed, and the document writer (null without --json). Set once, by `begin`. */
export let flags = {};
export let machine = null;
export function begin(run) {
  flags = run.flags;
  machine = run.machine;
}

/** Takes the owner's shipping address out of an error (src/settings.js): set before any command that could have read it runs. */
let scrubAddress = (text) => text;
export function scrubWith(fn) {
  scrubAddress = fn;
}
export const scrub = (text) => {
  try {
    return scrubAddress(text);
  } catch {
    return text; // no settings to scrub with
  }
};

/** Every error line passes here: the shipping address never reaches stderr, whatever a server echoed. */
export const errLine = (text) => console.error(scrub(String(text))); // with --json also without approval codes and typed keys (see where `machine` is made)

/** How a ledger row is named on screen: a checkout with its subtype (eip681, solana_pay, deposit), a gift card payment as such. */
export const kindLabel = (a) => (a.kind === "checkout" && a.checkout ? `checkout:${clean(a.checkout, 20)}` : a.kind === "x402" && a.purchase ? `x402:${clean(a.purchase, 20)}` : String(a.kind));

/** A command's answer: its text, or with --json its fields (`more`: the next step, or why it ends with another exit code than 0). */
export const out = (human, obj, more) => (machine ? machine.set(obj, more) : console.log(human));

/** The USD column of a ledger row: dollars, or "no price" for a token the limits cannot measure; a send of any asset also says what moved. */
export const usdText = (a) => {
  const base = a.unpriced === true ? "no price" : `$${roundUsd(Number(a.usd) || 0)}`;
  return a.kind === "send" && a.amount !== undefined && a.asset ? `${base} (${clean(a.amount, 40)} ${clean(a.asset, 60)})` : base;
};

export const limitText = (v) => (v === null ? "no limit" : `$${v}`);

export const say = (text) => {
  if (!flags.json) console.log(text);
};

/** "in 23 h 59 min" until an ISO time. */
export function untilText(t) {
  const ms = Date.parse(t) - Date.now();
  if (!(ms > 0)) return "now";
  return `in ${Math.floor(ms / 3_600_000)} h ${Math.floor((ms % 3_600_000) / 60_000)} min`;
}
