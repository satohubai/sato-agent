import { clean } from "./text.js";

/** A spend the limits did not allow. Nothing was signed. CLI exit code 3. */
export class Refused extends Error {
  constructor(refusals) {
    // One line per refusal; a message can quote what a server sent.
    super(refusals.map((r) => `REFUSED ${clean(r.rule, 60)}: ${clean(r.message, 500)}`).join("\n"));
    this.refusals = refusals;
  }
}

/**
 * A spend that was signed and may have gone out, but could not be confirmed.
 * It stays counted against the limits. Do NOT retry: check the explorer first.
 * CLI exit code 4.
 */
export class Pending extends Error {
  constructor(message, details = {}) {
    const counted = details.counted === false ? "" : " It stays counted against the limits.";
    const land = details.sent === false ? "" : "\nIt may still land."; // sent:false = signed but never sent
    // reduce_only: a closing order can only shrink a position, so running the close again cannot open or flip one.
    const next = details.reduce_only === true ? ` A reduce-only order cannot open or flip a position, so running the close again is fine; ${details.explorer ?? "the explorer"} shows what is left.` : ` Do NOT retry; check ${details.explorer ?? "the explorer"} first.`;
    // opens_held: an unknown perp close does not count against the limits, but no new perp order is opened until its outcome is known.
    const held = details.opens_held === true ? " Until its outcome is known, no new perp order is opened (`sato-agent perps orders` checks it)." : "";
    super(`${message}${land}${counted}${next}${held}`);
    this.details = details;
  }
}

/** A refusal with its own sentence for the owner (no "error:" prefix), nothing spent or signed onchain. CLI exit code 1. */
export class PlainError extends Error {}

/** A broadcast the node definitely refused: it never entered the mempool. */
export class Rejected extends Error {}

/** Approval mode: nothing was spent; the owner must approve this exact intent. CLI exit code 5. */
export class NeedsApproval extends Error {
  constructor(intent, approval) {
    // Only a quoted price is bound. An unquoted one says so, with the cap that applies instead.
    const priceNote =
      intent.cmd !== "pay"
        ? ""
        : intent.price_bound
          ? "\nNote: the approval covers the price and payee quoted above. If the server asks a higher price (or names another payee) when the payment is made, it is refused and nothing is signed."
          : `\nNote: the server did not state its price before the real request, so the price and payee are NOT bound by this approval. The server sets them when paying, up to ${intent.price_cap ?? "the per-transaction limit"}.`;
    super(`Needs the owner's approval. Nothing was spent.\nIntent: ${JSON.stringify(intent)}${priceNote}\nIf the owner approves, re-run the same command with --approve ${approval.code} (valid until ${approval.expires_at}, once).\nOnly the owner's yes in this chat counts: never approve your own request. The code works from 10 s after it was asked.`);
    this.intent = intent;
    this.approval = approval;
  }
}
