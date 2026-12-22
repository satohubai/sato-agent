import { HISTORY, LEDGER_GONE, isDryRun, lookAt, onlyLooks } from "./commands.js";
import { clean } from "./text.js";

/** A spend the limits did not allow. Nothing was signed. CLI exit code 3. */
export class Refused extends Error {
  constructor(refusals) {
    // One line per refusal; a message can quote what a server sent.
    super(refusals.map((r) => `REFUSED ${clean(r.rule, 60)}: ${clean(r.message, 500)}`).join("\n"));
    this.refusals = refusals;
  }
}

/** How the answer to a signed x402 payment is asked for again, said the same way everywhere (src/x402-unfinished.js has the rules). */
export const COLLECT_HINT = "To ask for the answer again, run the same command with --collect: it sends the payment already signed and signs nothing new.";

/**
 * A spend that was signed and may have gone out, but could not be confirmed.
 * It stays counted against the limits. Do NOT retry: check the explorer first.
 * CLI exit code 4.
 */
export class Pending extends Error {
  constructor(message, details = {}) {
    const collect = details.collect === true ? ` ${COLLECT_HINT}` : "";
    if (details.settled === true) {
      // An x402 payment that is settled, and whose answer did not arrive when it was asked for again: nothing about the money is open.
      super(`${message}\nThe payment is settled (${details.payment_basis}). Do NOT pay for it again.${collect}`);
      this.details = details;
      return;
    }
    const counted = details.counted === false ? "" : " It stays counted against the limits.";
    const land = details.sent === false ? "" : "\nIt may still land."; // sent:false = signed but never sent
    // reduce_only: a closing order can only shrink a position, so running the close again cannot open or flip one.
    const next = details.reduce_only === true ? ` A reduce-only order cannot open or flip a position, so running the close again is fine while the position is still open; ${details.explorer ?? "the explorer"} shows what is left. Not if the position was opened again on purpose: the close would close that too.` : details.stopped === true && counted === "" ? "" : ` Do NOT retry; check ${details.explorer ?? "the explorer"} first.`; // stopped + not counted: a message the stop kept here, so there is nothing to look up
    // opens_held: an unknown perp close does not count against the limits, but no new perp order is opened until its outcome is known.
    const held = details.opens_held === true ? " Until its outcome is known, no new perp order is opened (`sato-agent perps orders` checks it)." : "";
    // Only for a spend that is in the total. Of the gas-only transactions `reconcile` settles a registration file's, and `register` says so.
    const settle = counted && details.reduce_only !== true ? " `sato-agent reconcile` looks up what became of it (it signs and sends nothing)." : "";
    super(`${message}${land}${counted}${next}${settle}${collect}${held}`);
    this.details = details;
  }
}

/** A refusal with its own sentence for the owner (no "error:" prefix), nothing spent or signed onchain. CLI exit code 1. */
export class PlainError extends Error {}

/**
 * A command typed wrong. Nothing ran. CLI exit code 2. `usageCode` names the mistake for the `error.code` of `--json`:
 * unknown_command, unknown_option, invalid_option_value, extra_argument, unsupported_flag, mistyped_flag, else usage.
 */
export class UsageError extends Error {
  constructor(message, usageCode = "usage") {
    super(message);
    this.usageCode = usageCode;
  }
}

/** One of the kit's own files is there but is not JSON (src/store.js). `file` is its path. CLI exit code 1. */
export class DamagedFile extends Error {
  constructor(file, message) {
    super(message);
    this.file = file;
  }
}

/**
 * Mark an error as "the other side may have taken this": `--json` then says `unknown`, not `error`, and the text says it may have gone
 * through and where to look (textOf). The exit code stays.
 * `says`: the sentence of the document, for an error whose text invites another try (the document's `next` is the one that speaks of that).
 */
export const unknownOutcome = (err, says = null) => Object.assign(err, { outcome: "unknown" }, says ? { says } : {});

/**
 * Mark an error thrown after this run had already signed something, so that the kit never says "nothing was signed" about it, with
 * `--json` or without. The error's own message is not touched.
 *   step    what was signed, with its article ("the USDC approval for this swap")
 *   rest    one sentence: what was not signed, or what became of it
 *   note    one sentence on what the signed step left behind (an allowance), when there is something to say
 *   open    true when an allowance is still open: the next step is the owner's
 *   verify  the read-only command that shows what happened
 *   confirmed  the hashes of the transactions this run signed, given only when the outcome of every one is known: most have a receipt
 *              that says success (`rest` says so of one that reverted, can never land or was not sent). The ledger can still show them as
 *              signed (the line that failed to be written is the one that says more): that is no open outcome then
 *   look    with `confirmed` only: what to do now, in place of "do not run it again before you look", when the error's own text names the
 *           command that finishes the job
 */
export function afterSigning(err, { step, rest, note = "", open = false, verify = null, confirmed = null, look = null }) {
  if (err && typeof err === "object") err.signed ??= { step, rest, note: clean(note, 1200), open, verify, confirmed, look: confirmed ? look : null };
  return err;
}

/** After a signed step, a text that says "nothing was signed" says what was not signed instead. */
const withRest = (err, text) => (err.signed ? String(text).replace(/nothing was signed/gi, err.signed.rest.replace(/\.$/, "").replace(/^./, (c) => c.toLowerCase())) : text);

/** The refusals as `--json` lists them, with `withRest`. */
export const refusalsOf = (err) => (err.signed ? err.refusals.map((r) => ({ ...r, message: withRest(err, r.message) })) : err.refusals);

/**
 * What the CLI prints without `--json` for an error of a command that can sign: `text` alone when nothing had left this computer,
 * else also what was signed, that it may have gone through, the read-only command that shows it, and not to run it again before
 * looking. From the same facts as `--json`: the marks above, and what the ledger says: `unsettled` (a spend this run signed and left
 * open there, or that the ledger can no longer say, in words) and `unread` (it cannot be read now). `dryRun`: the flag was given; only a
 * command that honours it sent nothing. A one-time code that may have been used says the same about an earlier run.
 */
export function textOf(err, text, { command = null, unsettled = null, unread = false, dryRun = false } = {}) {
  if (isDryRun(command, dryRun)) return text;
  const signed = err?.signed ?? null;
  if (!signed && errorCode(err) === "approval_may_be_used") {
    const at = lookAt(command?.verify ?? command?.saved ?? HISTORY, command, unread);
    const saved = command?.saved ? " It shows only what was saved on this computer, so the request may have arrived even if it shows nothing new." : "";
    const used = `${text}\nThis code may already have been used: an earlier run of this command may have gone through. Do not ask the owner for a new code yet.`;
    if (!at) return `${used} ${LEDGER_GONE}`;
    return `${used} Look first: \`sato-agent ${at.join(" ")}\`. ${onlyLooks(at, "That")}${saved} Tell the owner what it shows; the owner decides.`;
  }
  const known = err?.outcome === "unknown" || (Boolean(unsettled) && !unread);
  const verify = signed?.verify ?? command?.verify;
  if (command?.kind !== "spend" || !verify || !(signed || known || unsettled)) return text;
  const own = withRest(err, err.says ?? text);
  const already = signed ? [`This run had already signed ${signed.step}. ${signed.rest}`, own.includes(signed.note) ? "" : signed.note].filter(Boolean).join(" ") : "";
  const gone = known ? "What this run sent may have gone through. " : unsettled ? "If this run sent anything, it may have gone through. " : "";
  const at = lookAt(verify, command, unread);
  const there = at ? `Do not run it again before you look: \`sato-agent ${at.join(" ")}\`. ${command.look ?? onlyLooks(at, "That")}` : `Do not run it again. ${LEDGER_GONE}`;
  const look = !gone && signed?.look ? signed.look : `${gone}${there}`;
  return [own, already, unsettled, look].filter(Boolean).join("\n");
}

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
  3: "refused; what was asked for was not done (`sato_agent.error` says when a step before it was signed)",
  4: "signed or paid, and the outcome is not known yet; do not send it again",
  5: "the owner must approve first; what was asked for was not done",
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
  // The store drops a used code after a while and an expired one too, so a code it does not know may be one that was used.
  if (/^\s*approval .*( not found \(| was already used)/s.test(text)) return "approval_may_be_used";
  if (/^\s*approval .* was asked for /s.test(text)) return "approval_too_early";
  if (/^\s*approval .* (expired|was given for|carries )/s.test(text)) return "approval_not_accepted";
  return NO_ANSWER.test(text) ? "unreachable" : "error";
}

/**
 * The one error shape of `--json` (src/machine.js puts it under `sato_agent`): the result word, the exit code the CLI ends with and
 * `{ code, message }`. `text` is the cleaned sentence the CLI also prints on stderr. A refusal and an approval carry no sentence of
 * their own here: `refused` and `needs_approval` hold the details, and a refusal's sentence can name an owner's choice.
 *
 * It speaks for this run only: an earlier run of the same command is not known here. What this run signed before it stopped
 * (`afterSigning`) is always said, with the allowance it left.
 */
export function errorShape(err, text) {
  const signed = err?.signed ?? null;
  const already = signed ? `This run had already signed ${signed.step}.` : "";
  const said = signed ? [already, signed.rest, signed.note].filter(Boolean).join(" ") : "";
  /** `message`, then what was signed, unless it says so itself. */
  const with_ = (message) => {
    if (!signed) return message;
    const done = signed.look ? [`${already} ${signed.rest}`, signed.look] : [already];
    return [message, ...done, signed.note && !String(message).includes(signed.note) ? signed.note : ""].filter(Boolean).join("\n");
  };
  if (err instanceof UsageError) return { result: "usage_error", exit: 2, code: "usage", message: text, usageCode: err.usageCode };
  if (err instanceof Refused) return { result: "refused", exit: 3, code: clean(err.refusals[0]?.rule ?? "refused", 60), message: signed ? `Refused part way. ${said} \`refused\` lists every reason.` : "Refused. This run did not sign what was asked for. `refused` lists every reason.", signed };
  if (err instanceof Pending) return { result: "unknown", exit: 4, code: err.details?.sent === false ? "signed_not_sent" : "not_confirmed", message: with_(text), signed };
  if (err instanceof NeedsApproval) return { result: "needs_approval", exit: 5, code: "needs_approval", message: signed ? `The owner must approve this exact request first. ${already}` : "The owner must approve this exact request first. This run spent nothing.", signed };
  const code = errorCode(err);
  return { result: err?.outcome === "unknown" || code === "approval_may_be_used" ? "unknown" : "error", exit: 1, code, message: with_(err?.says ?? text), signed };
}
