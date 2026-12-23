#!/usr/bin/env node
// sato-agent: give this machine's agent its own onchain wallet, with the owner's limits.
// Run `sato-agent help` for the commands. Exit codes: 0 ok, 1 error, 2 usage,
// 3 refused (nothing signed, or nothing more: the message says what already was), 4 signed but unconfirmed (do NOT retry),
// 5 needs the owner's approval (nothing spent).

import { format, parseArgs } from "node:util";
import { NeedsApproval, Pending, PlainError, Refused, UsageError, refusalsOf, textOf } from "../src/errors.js";
import { findCommand, isDryRun, refusesWhileStopped } from "../src/commands.js";
import { machineMode, wantsJson } from "../src/machine.js";
import { VERSION } from "../src/version.js";
import { clean, kitUpdateLine } from "../src/text.js";
import { recordSwapOutcome } from "../src/last-outcome.js";
import { kitUpdateShown, lastKitUpdate } from "../src/kit-update.js";
import { KEY_SHAPED, commandLineProblem, shownWord } from "../src/dry-run.js";
import { RESEARCH_FLAGS } from "../src/research/index.js";
import { grantProblem } from "../src/grants.js";
import { modulesFor } from "../src/modules.js";
import { hideRpc } from "../src/rpc-redact.js";
import { HUB_FLAGS } from "../src/hub/flags.js";
import { JOB_COMMANDS, jobRefusals, notedSpend, reachedReserve, requestDigest, startJob, validJobId, wroteRow } from "../src/jobs.js";
import { begin, errLine, kindLabel, scrub, scrubWith } from "../src/cli/io.js";

/**
 * Where each command lives. A file is loaded only when one of its commands runs, and nothing imported above reaches the wallet, a
 * signer, the ledger, an approval or a chain: `help`, `price` and `research` finish without any of them (test/module-loading.test.js
 * records the files a run loads and the paths it reads).
 */
/** The "Sato Hub data" commands: reads of the library. */
const HUB_WORDS = ["search", "resource", "skills", "preflight", "install-steps", "plan", "agents", "changes", "find-service"];
const LOADERS = [
  [["help", "price", "research"], () => import("../src/cli/light.js")],
  [["token", "check", "recommend"], () => import("../src/cli/lookup.js")],
  [HUB_WORDS, () => import("../src/cli/hub.js")],
  [["mcp"], () => import("../src/cli/mcp.js")],
  [["doctor"], () => import("../src/cli/doctor.js")],
  [["address", "balance", "history", "proof", "status", "reconcile"], () => import("../src/cli/look.js")],
  [["job", "jobs", "holds", "authority"], () => import("../src/cli/jobs.js")],
  [["overview"], () => import("../src/overview/cli.js")],
  [["init", "backup", "restore", "repair", "unpause", "policy", "keys"], () => import("../src/cli/owner.js")],
  [["settings", "referral"], () => import("../src/cli/settings.js")],
  [["swap", "bridge"], () => import("../src/cli/trading.js")],
  [["perps"], () => import("../src/cli/perps.js")],
  [["send", "pay", "buy", "checkout", "giftcard", "order", "orders"], () => import("../src/cli/payments.js")],
  [["register", "join", "passport"], () => import("../src/cli/identity.js")],
  [["stop", "resume"], () => import("../src/cli/stop.js")],
];
/** These read none of this agent's files, not even to word an error (`stop` reads the stop itself, and must work when the rest is damaged). */
const READS_NOTHING = [...LOADERS[0][0], ...HUB_WORDS, "mcp", "stop"];

// Every line this process prints passes here, on both outputs: an RPC address the owner set is shown as its host only, because the rest
// of it often holds an access key and error texts repeat it (src/rpc-redact.js). With --json the lines go to stderr by way of `machine`.
const printed = { log: console.log.bind(console), error: console.error.bind(console) };
console.log = console.info = console.debug = (...args) => printed.log(hideRpc(format(...args)));
console.error = console.warn = (...args) => printed.error(hideRpc(format(...args)));

let flags;
let positionals;
let tokens;
try {
  ({ values: flags, positionals, tokens } = parseArgs({
    allowPositionals: true,
    strict: true,
    tokens: true,
    options: {
      json: { type: "boolean" },
      chain: { type: "string" },
      chains: { type: "string" },
      modules: { type: "string" },
      cluster: { type: "string" },
      to: { type: "string" },
      amount: { type: "string" },
      asset: { type: "string" },
      "per-tx": { type: "string" },
      "per-day": { type: "string" },
      allow: { type: "string" },
      "check-gate": { type: "string" },
      "on-check-unavailable": { type: "string" },
      approval: { type: "string" },
      approve: { type: "string" },
      "job-id": { type: "string" },
      "unit-cap": { type: "string", multiple: true },
      open: { type: "boolean" },
      collect: { type: "boolean" },
      "give-up": { type: "boolean" },
      method: { type: "string" },
      data: { type: "string" },
      header: { type: "string", multiple: true },
      name: { type: "string" },
      description: { type: "string" },
      image: { type: "string" },
      service: { type: "string", multiple: true },
      "x402-support": { type: "boolean" },
      passport: { type: "string" },
      wallet: { type: "string" },
      via: { type: "string" },
      "no-solana": { type: "boolean" },
      "agent-id": { type: "string" },
      again: { type: "boolean" },
      resume: { type: "string" },
      "skip-check": { type: "boolean" },
      "dry-run": { type: "boolean" },
      "swap-slippage-bps": { type: "string" },
      "to-chain": { type: "string" },
      receive: { type: "string" },
      id: { type: "string" },
      bridges: { type: "string" },
      swaps: { type: "string" },
      "max-trades-per-day": { type: "string" },
      from: { type: "string" },
      "from-decimals": { type: "string" },
      "to-decimals": { type: "string" },
      "slippage-bps": { type: "string" },
      since: { type: "string" },
      purchases: { type: "string" },
      value: { type: "string" },
      country: { type: "string" },
      refill: { type: "string" },
      kind: { type: "string" },
      category: { type: "string" },
      limit: { type: "string" },
      offset: { type: "string" },
      "max-price": { type: "string" },
      "no-save": { type: "boolean" },
      "ship-name": { type: "string" },
      "ship-line1": { type: "string" },
      "ship-line2": { type: "string" },
      "ship-city": { type: "string" },
      "ship-state": { type: "string" },
      "ship-zip": { type: "string" },
      "ship-country": { type: "string" },
      "ship-email": { type: "string" },
      "ship-clear": { type: "boolean" },
      referrer: { type: "string" },
      "no-referrer": { type: "boolean" },
      payout: { type: "string" },
      when: { type: "string" },
      stdin: { type: "boolean" },
      available: { type: "boolean" },
      wait: { type: "string" },
      reveal: { type: "boolean" },
      import: { type: "boolean" },
      perps: { type: "string" },
      "perp-markets": { type: "string" },
      "perp-max-order": { type: "string" },
      "perp-max-day": { type: "string" },
      "perp-max-leverage": { type: "string" },
      "perp-max-orders-per-day": { type: "string" },
      "key-days": { type: "string" },
      market: { type: "string" },
      side: { type: "string" },
      size: { type: "string" },
      leverage: { type: "string" },
      ...Object.fromEntries(RESEARCH_FLAGS.map((flag) => [flag, { type: "string" }])),
    },
  }));
} catch (err) {
  // parseArgs repeats an unknown option as it was typed; a key pasted behind two dashes is not repeated on either output.
  const message = KEY_SHAPED.test(err.message) ? "One of the options that were typed is not known. It is not repeated here: it could be a key" : err.message;
  usageExit(message, undefined, { ERR_PARSE_ARGS_UNKNOWN_OPTION: "unknown_option", ERR_PARSE_ARGS_INVALID_OPTION_VALUE: "invalid_option_value" }[err.code]);
}

/** A command line that must not run: the sentence on stderr (`text`), exit 2, and with --json the document too (src/machine.js). */
function usageExit(message, text, code) {
  // `research` repeats nothing that was typed: an unknown option can be a mistyped value.
  if (message.startsWith("Unknown option") && process.argv.slice(2).includes("research")) message = "One of the options that were typed is not known. It is not repeated here, and nothing was requested";
  text ??= `usage error: ${message}\nRun \`sato-agent help\`.`;
  if (!wantsJson(process.argv.slice(2))) {
    console.error(text);
    process.exit(2);
  }
  outliveReader();
  const words = positionals ?? process.argv.slice(2).filter((a) => !a.startsWith("-"));
  const mode = machineMode({ words, version: VERSION, write: (t) => process.stdout.write(t), restore: Boolean(flags?.import), typed: process.argv.slice(2) });
  console.error(mode.clean(text));
  mode.fail(new UsageError(message, code), { text: message });
  process.exit(2);
}

/**
 * JSON mode: whoever started this run may have stopped reading (a host's timeout, `| head`). What was signed is signed: a document or
 * a line that can no longer be written changes neither the run nor its exit code, and prints no stack trace.
 */
function outliveReader() {
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
}

// Refused here, before a file is read or a request made (src/dry-run.js): --dry-run on a command with no dry run, a word nobody reads,
// and --market on `perps close-all`.
const [cmd = "help"] = positionals;
const load = LOADERS.find(([commands]) => commands.includes(cmd))?.[1];
const problem = commandLineProblem(positionals, flags, tokens);
if (problem) usageExit(clean(problem.message, 500), `usage: ${clean(problem.message, 500)}`, load ? problem.code : "unknown_command");

// parseArgs knows one list of flags for every command. These two are `price`'s alone, and any other command must refuse them, as it
// refuses a flag that does not exist: `swap` reads a token's decimals from the chain, so a number given to it would be ignored.
for (const flag of ["from-decimals", "to-decimals"]) {
  if (cmd !== "price" && flags[flag] !== undefined) {
    usageExit(`--${flag} is for \`price\` only`, undefined, "unsupported_flag");
  }
}
// These two speak of an earlier `pay`. A command that ignored them would sign a new payment instead.
for (const flag of ["collect", "give-up"]) if (flags[flag] && !["pay", "buy"].includes(cmd)) usageExit(`--${flag} is for \`pay\` only (and \`buy\` with an x402 link)`, undefined, "unsupported_flag");
if (flags.collect && flags["give-up"]) usageExit("--collect and --give-up are two different things: use one");
if (flags.open && cmd !== "jobs") usageExit("--open is for `jobs` only", undefined, "unsupported_flag");
for (const flag of RESEARCH_FLAGS) if (cmd !== "research" && flags[flag] !== undefined) usageExit(`--${flag} is for \`research\` only`, undefined, "unsupported_flag");
for (const [flag, takers] of Object.entries(HUB_FLAGS)) if (!takers.includes(cmd) && flags[flag] !== undefined) usageExit(`--${flag} is for \`${takers.join("`, `")}\` only`, undefined, "unsupported_flag");
// JSON mode (src/machine.js): the commands hand their fields to `machine`, which writes ONE document when the run ends. Whatever else
// would have been printed on standard output goes to stderr, so standard output holds that document and nothing more.
const startedAt = Date.now();
const typed = findCommand(positionals, { restore: Boolean(flags.import) });
// The job of this run (src/jobs.js): every spending command has one. `--collect` and `--give-up` speak of an earlier payment.
const takesJob = JOB_COMMANDS.includes(typed?.name) && !flags.collect && !flags["give-up"];
// The output of these ends in something that is copied or piped (a paid answer, a gift card code): their job line goes to stderr.
const endsInData = ["pay", "buy", "giftcard buy"].includes(typed?.name);
if (flags["job-id"] !== undefined && !takesJob) usageExit(`--job-id is for a spend: ${JOB_COMMANDS.join(", ")}`, undefined, "unsupported_flag");
if (flags["job-id"] !== undefined && !validJobId(flags["job-id"])) usageExit("--job-id is 1 to 100 letters, digits, dots, underscores, colons or hyphens, starting with a letter or digit");
let job = null;
// The modules the owner chose (src/modules.js), asked before anything else is opened: a command outside them ends in main(), having read
// the policy and its seal and nothing more. null when it may run, which it always may when no modules were chosen.
const notGranted = await grantProblem(modulesFor(positionals, flags));
let ledger = null; // src/ledger.js, for a command that can sign (ledgerSays)
let ledgerRead = false; // could such a command read the ledger when it started?
if (typed?.kind === "spend" && !notGranted) {
  ledger = await import("../src/ledger.js");
  try {
    ledger.read();
    ledgerRead = true;
  } catch {
    /* the command itself reports it */
  }
}
// The owner's stop (src/stop.js), read before anything is previewed, approved or asked of a server. Each signature reads it again.
let stoppedAtStart = null;
let stoppedDryRun = false;
if (refusesWhileStopped(typed, flags) && !notGranted) {
  const { startUnderStop } = await import("../src/stop.js");
  const refusals = startUnderStop(typed.name);
  if (refusals.length && isDryRun(typed, flags["dry-run"])) stoppedDryRun = true;
  else if (refusals.length) stoppedAtStart = new Refused(refusals);
}
const machine = flags.json
  ? machineMode({ words: positionals, version: VERSION, write: (text) => process.stdout.write(text), dryRun: Boolean(flags["dry-run"]), restore: Boolean(flags.import), secrets: [flags.approve], typed: process.argv.slice(2) })
  : null;
if (machine) {
  outliveReader();
  const toStderr = console.error.bind(console);
  console.log = console.info = console.debug = console.warn = console.error = (...args) => toStderr(machine.clean(format(...args)));
  process.on("exit", (code) => {
    process.exitCode = machine.atExit(code);
  });
}
begin({ flags, machine });

async function main() {
  if (notGranted) throw notGranted;
  if (stoppedAtStart) throw stoppedAtStart;
  if (stoppedDryRun) errLine("The kit is stopped in this folder. This dry run signs no payment; without --dry-run the same command is refused until the owner runs `sato-agent resume`.");
  if (!READS_NOTHING.includes(cmd)) scrubWith((await import("../src/settings.js")).scrubAddress);
  if (!load) throw new UsageError(`unknown command ${shownWord(cmd)}. Run \`sato-agent help\`.`, "unknown_command");
  if (takesJob && !flags["dry-run"]) {
    job = startJob({ supplied: flags["job-id"], digest: requestDigest(positionals, flags) });
    if (job.supplied && (await existingJob())) return;
  }
  return (await load()).main(cmd, positionals.slice(1));
}

/**
 * The caller's own job id is already on record: with another request it is refused; with this one, what is on record is given
 * back and nothing is done. Exit 0 once settled, 1 when it moved nothing, 4 while its outcome is not known.
 */
async function existingJob() {
  const { read } = await import("../src/ledger.js");
  const rows = read().rows.filter((r) => r.job_id === job.id);
  if (!rows.length) return false;
  if (rows.some((r) => r.job_digest !== job.digest)) throw new Refused(jobRefusals(rows));
  const { allJobs } = await import("../src/cli/jobs.js");
  const found = allJobs().find((j) => j.job_id === job.id);
  process.exitCode = found.state === "settled" ? 0 : ["failed", "refused"].includes(found.state) ? 1 : 4;
  const next = found.state === "settled" ? "It happened once; nothing was done again." : process.exitCode === 1 ? "It moved nothing and was not tried again: a new attempt needs a new job id." : "Its outcome is not known and it was not sent again. Look it up with `sato-agent reconcile`.";
  const text = [`existing: job ${job.id} is ${found.state}. ${next}`, ...found.references.map((r) => `  ${clean(r, 200)}`)].join("\n");
  machine ? machine.set({ job_id: job.id, existing: true, job: found }) : console.log(text);
  return true;
}

/** Name the job once something is on record under it (or the caller named it): with --json as `job_id`, else with the output of the run it belongs to. */
function announceJob(line = errLine) {
  if (!job || !(job.supplied || wroteRow())) return;
  if (machine) machine.set({ job_id: job.id });
  else line(`Job: ${job.id}`);
}

/** A refusal made before the reservation, for the shadow log (the ledger's own refusals are logged where it decides). */
async function shadowEarlyRefusal(err) {
  if (!job || reachedReserve() || !(err instanceof Refused) || !["on", "shadow"].includes(process.env.SATO_AGENT_AUTHORITY)) return;
  const rules = err.refusals.map((r) => r.rule);
  if (rules.every((r) => r.startsWith("job_"))) return;
  const { shadowRefusal } = await import("../src/authority/shadow.js");
  const point = typed.name.startsWith("perps") ? "perp" : typed.name === "giftcard buy" ? "order" : typed.name;
  const { read } = await import("../src/ledger.js");
  shadowRefusal({ point, spend: notedSpend(), rules, rows: read().rows });
}

/**
 * What the ledger says about this run, for textOf (src/errors.js) and the document. Reads only.
 *   unsettled  a spend this run signed that has no definite end there, in words; null when there is none. A ledger that could be read
 *              when this run started and cannot be now could hold one, and says so
 *   unread     the ledger cannot be read now, so a command that reads it cannot show anything either
 * A row at NOT_SENT has nothing out there that can still move money. Every transaction, x402 payment and perps order writes the line of
 * its signature first and only then sends: `signed`, `approval_signed`, or `reset_signed` for the reset of an approval. A write that
 * fails sends nothing. So the first three never left this computer. What goes out without such a line moves no money by itself: a perps
 * leverage update (its order's row still says `reserved`), a cancel, turning perps on or off, a sign-in to Bitrefill, a message to
 * Sato Hub. `failed` is written when nothing left it, with proof that what left it can move nothing (src/reconcile.js), or for a
 * registration file whose transaction reverted, which moves no money either way.
 * `err`: what the run ended with. When a receipt proved every transaction it sent (`confirmed`, src/errors.js), a line of one of those
 * that still says "signed" is not open, and a ledger that cannot be read hides nothing about this run.
 */
const NOT_SENT = ["submitted", "reserved", "signed_not_sent", "failed"];
function ledgerSays(err) {
  if (!ledger || isDryRun(typed, flags["dry-run"])) return {};
  const confirmed = err?.signed?.confirmed?.map((h) => h.toLowerCase()) ?? null;
  const proven = (a) => typeof a.tx === "string" && confirmed !== null && confirmed.includes(a.tx.toLowerCase());
  try {
    const { PERP_OUTCOMES, actions, perpOrders } = ledger;
    const rows = ledger.read();
    const since = (at) => Date.parse(at) >= startedAt;
    const open = [...actions(rows).filter((a) => since(a.first_ts)), ...perpOrders(rows).filter((o) => since(o.reserved_at))].filter((a) => ![...NOT_SENT, ...PERP_OUTCOMES].includes(a.status) && !proven(a));
    return { unsettled: open.length ? `The ledger shows a ${kindLabel(open[0])} from this run with the status "${clean(open[0].status, 40)}".` : null };
  } catch {
    return { unread: true, unsettled: ledgerRead && !confirmed ? "The ledger could be read when this run started and cannot be read now, so this kit cannot say what this run sent." : null };
  }
}

/** Without `--json`: an error's text, plus what may have left this computer and where to look (textOf, src/errors.js). */
const withLook = (err, text, says = {}) => textOf(err, text, { command: typed, dryRun: Boolean(flags["dry-run"]), ...says });

/** JSON mode: the document for an error. The refusal, pending and approval fields are the ones the CLI has always printed. */
function failJson(err, { kitUpdate = null, text, code } = {}) {
  if (err instanceof Refused) return machine.fail(err, { extra: { refused: refusalsOf(err), ...(kitUpdate ? { kit_update: kitUpdate } : {}) }, scrub, unread: ledgerSays(err).unread });
  if (err instanceof Pending) return machine.fail(err, { text: err.message, extra: { pending: err.details, message: err.message, ...(err.result ? { result: err.result } : {}) }, scrub, unread: ledgerSays(err).unread });
  if (err instanceof NeedsApproval) {
    // The one-time code works for whoever holds it, so it stays out of JSON: the owner's text output is the one place that prints it.
    machine.hide(err.approval.code);
    const extra = { needs_approval: { code: null, code_withheld: true, expires_at: err.approval.expires_at, intent: err.intent, ...(err.reasons ? { reasons: err.reasons } : {}), ...(err.cost_ceiling_pct ? { cost_ceiling_pct: err.cost_ceiling_pct } : {}), ...(err.fee_line ? { fee: err.fee_line } : {}), ...(err.card?.length ? { card: err.card } : {}) } };
    return machine.fail(err, { extra }); // not scrubbed: the card is there to be read by the owner, and can name the recipient
  }
  return machine.fail(err, { text, code, scrub, ...ledgerSays(err) });
}

main().then(() => {
  announceJob(process.exitCode || endsInData ? errLine : (text) => console.log(text));
  machine?.finish(process.exitCode ?? 0);
}).catch(async (err) => {
  announceJob();
  await shadowEarlyRefusal(err).catch(() => {});
  // A swap that ended without a swap leaves one note (exit code + rule ids, nothing else), sent once
  // with the next swap quote so Sato Hub can see why the kit stopped (src/last-outcome.js).
  // A signed swap that is not confirmed yet (exit 4) leaves no note: it may still land.
  if (cmd === "swap" && !(err instanceof Pending) && err !== notGranted && err !== stoppedAtStart) {
    const exit = err instanceof Refused ? 3 : err instanceof PlainError ? 1 : err instanceof NeedsApproval ? 5 : err instanceof UsageError ? 2 : 1;
    const rules = err instanceof Refused ? err.refusals.map((r) => r.rule) : err instanceof NeedsApproval ? (err.reason_codes ?? []) : [];
    if (typeof err?.code === "string") rules.push(err.code); // e.g. solana_swap.route_unbuildable; anything not a plain rule id is dropped
    recordSwapOutcome({ exit, rules });
  }
  // A swap stopped after Sato Hub's VERIFIED answer said a newer kit is needed: that notice is still shown (information only,
  // on stderr; it changes nothing about the refusal or the exit code). Never for an unverified answer (src/kit-update.js).
  const kitUpdate = cmd === "swap" ? lastKitUpdate() : null;
  if (kitUpdate && !flags.json && !kitUpdateShown()) errLine(clean(kitUpdateLine(kitUpdate), 1000));
  if (err instanceof Refused) {
    if (machine) failJson(err, { kitUpdate });
    else errLine(withLook(err, err.message, { unread: ledgerSays(err).unread }));
    process.exit(3);
  }
  if (err instanceof PlainError) {
    const text = err.message.split("\n").map((l) => clean(l, 600)).join("\n"); // its own sentences, one cleaned line each (some quote Sato Hub)
    errLine(machine ? (err.says ?? text) : withLook(err, text, ledgerSays(err))); // `says`: the document's own sentence, where the text invites another try
    if (machine) failJson(err, { text });
    process.exit(1);
  }
  if (err instanceof Pending) {
    // A perps open/close carries its whole result (close-all: every market's outcome, not only the unknown one).
    if (machine) failJson(err);
    else {
      if (Array.isArray(err.lines) && err.lines.length) console.log(err.lines.join("\n"));
      errLine(err.message);
    }
    process.exit(4);
  }
  if (err instanceof NeedsApproval) {
    // A purchase's price card goes to stdout (it can name the order's recipient, which never goes in an error message).
    if (machine) failJson(err);
    else {
      if (err.card?.length) console.log(err.card.join("\n"));
      errLine(err.message);
    }
    process.exit(5);
  }
  let hint = "";
  // Out of funds: tell the owner exactly where to send them, instead of a bare error. Only for a command that spends: a lookup can
  // pass on the same words from someone else's server, and it must not open the wallet for them.
  if (typed?.kind === "spend" && /exceeds balance|insufficient (funds|lamports)|insufficient balance|custom program error: 0x1\b/i.test(`${err.shortMessage || ""} ${err.message || ""}`)) {
    try {
      const a = (await import("../src/wallet.js")).addresses();
      hint = `\nThe wallet may be short of funds. Deposit address: Base ${a.base} (USDC + a little ETH for gas) · Solana ${a.solana} (USDC + a little SOL).`;
    } catch {
      /* no wallet yet */
    }
  }
  // viem / x402 errors can echo server input: one cleaned line.
  const text = err instanceof UsageError ? clean(err.message, 500) : `${clean(err.shortMessage || err.message, 1000)}${hint}`;
  errLine(err instanceof UsageError ? `usage: ${text}` : machine ? `error: ${text}` : withLook(err, `error: ${text}`, ledgerSays(err)));
  if (machine) failJson(err, { text, code: hint ? "insufficient_funds" : undefined });
  process.exit(err instanceof UsageError ? 2 : 1);
});
