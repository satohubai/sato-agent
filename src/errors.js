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

/** A command typed wrong. Nothing ran. CLI exit code 2. */
export class UsageError extends Error {}

/** One of the kit's own files is there but is not JSON (src/store.js). `file` is its path. CLI exit code 1. */
export class DamagedFile extends Error {
  constructor(file, message) {
    super(message);
    this.file = file;
  }
}

/** A broadcast the node definitely refused: it never entered the mempool. */
export class Rejected extends Error {}

/** Mark an error as "the other side may have taken this": `--json` then says `unknown`, not `error`. The text and the exit code stay. */
export const unknownOutcome = (err) => Object.assign(err, { outcome: "unknown" });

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

/** What each exit code means, as `help --json` prints it. The README has the longer version. */
export const EXIT_CODES = Object.freeze({
  0: "done, or the answer to a question",
  1: "it did not finish; `sato_agent.result` says whether the outcome is known",
  2: "the command was typed wrong; nothing ran",
  3: "refused; nothing was signed",
  4: "signed or paid, and the outcome is not known yet; do not send it again",
  5: "the owner must approve first; nothing was spent",
});

const CODE = /^[a-z0-9_.-]{1,64}$/;
const TIMED_OUT = /timed? ?out|did not answer within/i;
const NO_ANSWER = /did not answer|did not arrive|couldn't reach|no answer|fetch failed|network blocked|unreachable|ECONN|ENOTFOUND/i;

/** A short machine code for an error that has no refusals: its own, or what its words say (timeout, unreachable). */
export function errorCode(err) {
  if (typeof err?.code === "string" && CODE.test(err.code)) return err.code;
  const text = `${err?.shortMessage ?? ""} ${err?.message ?? err ?? ""}`;
  // By its words too: a few commands pass on only the message.
  if (err instanceof DamagedFile || / could not be read as JSON, so it may be damaged\. /.test(text)) return "file_damaged";
  if (err?.name === "TimeoutError" || err?.name === "AbortError" || TIMED_OUT.test(text)) return "timeout";
  if (/^\s*approval \S+ (not found|was |expired|carries )/.test(text)) return "approval_not_accepted";
  return NO_ANSWER.test(text) ? "unreachable" : "error";
}

/**
 * The one error shape of `--json` (src/machine.js puts it under `sato_agent`): the result word, the exit code the CLI ends with and
 * `{ code, message }`. `text` is the cleaned sentence the CLI also prints on stderr. A refusal and an approval carry no sentence of
 * their own here: `refused` and `needs_approval` hold the details, and a refusal's sentence can name an owner's choice.
 */
export function errorShape(err, text) {
  if (err instanceof UsageError) return { result: "usage_error", exit: 2, code: "usage", message: text };
  if (err instanceof Refused) return { result: "refused", exit: 3, code: clean(err.refusals[0]?.rule ?? "refused", 60), message: "Refused. Nothing was signed. `refused` lists every reason." };
  if (err instanceof Pending) return { result: "unknown", exit: 4, code: err.details?.sent === false ? "signed_not_sent" : "not_confirmed", message: text };
  if (err instanceof NeedsApproval) return { result: "needs_approval", exit: 5, code: "needs_approval", message: "The owner must approve this exact request first. Nothing was spent." };
  return { result: err?.outcome === "unknown" ? "unknown" : "error", exit: 1, code: errorCode(err), message: text };
}
