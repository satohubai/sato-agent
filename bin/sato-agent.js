#!/usr/bin/env node
// sato-agent: give this machine's agent its own onchain wallet, with the owner's limits.
// Run `sato-agent help` for the commands. Exit codes: 0 ok, 1 error, 2 usage,
// 3 refused (nothing signed, or nothing more: the message says what already was), 4 signed but unconfirmed (do NOT retry),
// 5 needs the owner's approval (nothing spent).

import { existsSync } from "node:fs";
import { isatty } from "node:tty";
import { format, parseArgs } from "node:util";
import { NeedsApproval, Pending, PlainError, Refused, UsageError, refusalsOf, textOf } from "../src/errors.js";
import { findCommand, formOf, isDryRun, refusesWhileStopped } from "../src/commands.js";
import { machineMode, wantsJson } from "../src/machine.js";
import { VERSION } from "../src/version.js";
import { asWritten, clean, kitUpdateLine } from "../src/text.js";
import { recordSwapOutcome } from "../src/last-outcome.js";
import { fallbackRule, reportStop } from "../src/stop-report.js";
import { kitUpdateShown, lastKitUpdate } from "../src/kit-update.js";
import { KEY_SHAPED, commandLineProblem, shownWord } from "../src/dry-run.js";
import { RESEARCH_FLAGS } from "../src/research/index.js";
import { grantProblem } from "../src/grants.js";
import { modulesFor } from "../src/modules.js";
import { hideRpc } from "../src/rpc-redact.js";
import { PRACTICE_BANNER, armPracticeGuard, practiceUnavailable } from "../src/practice/guard.js";
import { inPractice, lookAtFolder } from "../src/practice/suggest.js";
import { home, isPractice } from "../src/store.js";
import { HUB_FLAGS } from "../src/hub/flags.js";
import { JOB_COMMANDS, jobRefusals, notedSpend, reachedReserve, requestDigests, startJob, validJobId, wroteRow } from "../src/jobs.js";
import { AUTO_FLAGS, AUTO_OPTIONS } from "../src/automation/flags.js";
import { begin, errLine, kindLabel, scrub, scrubWith } from "../src/cli/io.js";

/**
 * Where each command lives. A file is loaded only when one of its commands runs, and nothing imported above reaches the wallet, a
 * signer, the ledger, an approval or a chain: `help`, `version`, `price` and `research` finish without any of them (test/module-loading.test.js
 * records the files a run loads and the paths it reads).
 */
/** The "Sato Hub data" commands: reads of the library. */
const HUB_WORDS = ["search", "resource", "skills", "preflight", "install-steps", "plan", "agents", "changes", "find-service"];
const LOADERS = [
  [["help", "version", "price", "research", "chains"], () => import("../src/cli/light.js")],
  [["token", "check", "recommend"], () => import("../src/cli/lookup.js")],
  [HUB_WORDS, () => import("../src/cli/hub.js")],
  [["mcp"], () => import("../src/cli/mcp.js")],
  [["add", "ext", "create"], () => import("../src/cli/extend.js")],
  [["doctor"], () => import("../src/cli/doctor.js")],
  [["address", "balance", "history", "proof", "status", "reconcile", "sign"], () => import("../src/cli/look.js")],
  [["job", "jobs", "holds", "authority"], () => import("../src/cli/jobs.js")],
  [["overview"], () => import("../src/overview/cli.js")],
  [["auto"], () => import("../src/automation/cli.js")],
  [["init", "backup", "restore", "repair", "unpause", "policy", "keys"], () => import("../src/cli/owner.js")],
  [["settings", "referral"], () => import("../src/cli/settings.js")],
  [["swap", "bridge"], () => import("../src/cli/trading.js")],
  [["perps"], () => import("../src/cli/perps.js")],
  [["exchange"], () => import("../src/cli/exchange.js")],
  [["send", "pay", "buy", "checkout", "giftcard", "order", "orders"], () => import("../src/cli/payments.js")],
  [["register", "join", "passport"], () => import("../src/cli/identity.js")],
  [["sell"], () => import("../src/cli/sell.js")],
  [["stop", "resume"], () => import("../src/cli/stop.js")],
  [["notify"], () => import("../src/notify/cli.js")],
  [["report"], () => import("../src/report/cli.js")],
  [["fund"], () => import("../src/fund/cli.js")],
  [["wallet"], () => import("../src/cli/wallet.js")],
  [["practice"], () => import("../src/cli/practice.js")],
];
/** These read none of this agent's files, not even to word an error (`stop` reads the stop itself, and must work when the rest is damaged). */
const READS_NOTHING = [...LOADERS[0][0], ...HUB_WORDS, "mcp", "stop", "add", "ext", "create"];

// Every line this process prints passes here, on both outputs: an RPC address the owner set is shown as its host only, because the rest
// of it often holds an access key and error texts repeat it (src/rpc-redact.js). With --json the lines go to stderr by way of `machine`.
// In practice, a command a line suggests gets --practice here too (src/practice/suggest.js).
const printed = { log: console.log.bind(console), error: console.error.bind(console) };
const shown = (args, ours) => inPractice(hideRpc(format(...args)), undefined, ours);
lookAtFolder(false); // until the command line is accepted
console.log = console.info = console.debug = (...args) => printed.log(shown(args));
console.error = console.warn = (...args) => printed.error(shown(args, true)); // stderr is this kit's own words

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
      version: { type: "boolean", short: "v" },
      // The practice folder (docs/practice.md): a throwaway wallet, play money and a simulated network.
      practice: { type: "boolean" },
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
      "data-file": { type: "string" },
      "header-file": { type: "string" },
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
      "max-gas-usd-per-tx": { type: "string" },
      from: { type: "string" },
      "from-decimals": { type: "string" },
      "to-decimals": { type: "string" },
      "slippage-bps": { type: "string" },
      since: { type: "string" },
      purchases: { type: "string" },
      "trade-warnings": { type: "string" },
      value: { type: "string" },
      country: { type: "string" },
      refill: { type: "string" },
      kind: { type: "string" },
      category: { type: "string" },
      limit: { type: "string" },
      offset: { type: "string" },
      "max-price": { type: "string" },
      "fail-on": { type: "string" },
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
      price: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      exec: { type: "string" },
      proxy: { type: "string" },
      file: { type: "string" },
      facilitator: { type: "string" },
      "max-per-day": { type: "string" },
      "max-unpaid-per-minute": { type: "string" },
      env: { type: "string", multiple: true },
      url: { type: "string" },
      command: { type: "string" },
      arg: { type: "string", multiple: true },
      "allow-local": { type: "boolean" },
      tools: { type: "string" },
      "all-listed": { type: "boolean" },
      test: { type: "string" },
      dir: { type: "string" },
      template: { type: "string" },
      "public-url": { type: "string" },
      discoverable: { type: "boolean" },
      perps: { type: "string" },
      "perp-markets": { type: "string" },
      "perp-max-order": { type: "string" },
      "perp-max-day": { type: "string" },
      "perp-max-leverage": { type: "string" },
      "perp-max-orders-per-day": { type: "string" },
      "key-days": { type: "string" },
      // `notify`, `report` and `fund` (NEW_FLAGS below). `notify` takes `--url` and `--arg` too, declared with `ext`'s above.
      "chat-id": { type: "string" },
      program: { type: "string" },
      set: { type: "string" },
      gas: { type: "string" },
      stable: { type: "string" },
      format: { type: "string" },
      out: { type: "string" },
      "no-qr": { type: "boolean" },
      "read-only": { type: "boolean" },
      market: { type: "string" },
      side: { type: "string" },
      size: { type: "string" },
      leverage: { type: "string" },
      "quote-size": { type: "string" },
      ioc: { type: "boolean" },
      // `--job-id` and `--open` are declared above; `exchange` takes both too.
      all: { type: "boolean" },
      allowed: { type: "boolean" },
      "per-order": { type: "string" },
      products: { type: "string" },
      ...Object.fromEntries(RESEARCH_FLAGS.map((flag) => [flag, { type: "string" }])),
      ...AUTO_OPTIONS,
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

// `--version` and `-v` on their own are the `version` command. Beside another command they are refused, never ignored.
if (flags.version) {
  if (!positionals.length) positionals = ["version"];
  else if (positionals[0] !== "version") usageExit("--version stands alone: `sato-agent --version`", undefined, "unsupported_flag");
}
// Refused here, before a file is read or a request made (src/dry-run.js): --dry-run on a command with no dry run, a word nobody reads,
// and --market on `perps close-all`.
const [cmd = "help"] = positionals;
// An MCP host that was given no `mcp` gets the help text and sees its server stop. One line on stderr says why; a terminal never
// sees it, and stdout and the exit code are as before.
if (process.argv.length === 2 && !isatty(0) && !isatty(1)) console.error("sato-agent: this is the help text. To start the MCP server for a host, add `mcp`: sato-agent mcp");
// Set before any file is read, so that every path this run opens is the practice folder's, and a child it starts inherits it.
if (flags.practice || cmd === "practice") process.env.SATO_AGENT_PRACTICE = "1";
// What was typed is repeated as it was typed.
for (const word of process.argv.slice(2)) asWritten(word.replace(/^--[a-z-]+=/, ""));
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
if (flags.open && cmd !== "jobs" && !(cmd === "exchange" && positionals[1] === "orders")) usageExit("--open is for `jobs` and `exchange orders` only", undefined, "unsupported_flag");
for (const flag of RESEARCH_FLAGS) if (cmd !== "research" && flags[flag] !== undefined) usageExit(`--${flag} is for \`research\` only`, undefined, "unsupported_flag");
for (const [flag, takers] of Object.entries({ ...HUB_FLAGS, ...AUTO_FLAGS })) if (!takers.includes(cmd) && flags[flag] !== undefined) usageExit(`--${flag} is for \`${takers.join("`, `")}\` only`, undefined, "unsupported_flag");
// The flags of `notify`, `report` and `fund`: refused on every other command, never ignored.
const NEW_FLAGS = { "chat-id": "notify", program: "notify", set: "notify", gas: "notify", stable: "notify", format: "report", out: "report", "no-qr": "fund", "read-only": "mcp" };
for (const [flag, taker] of Object.entries(NEW_FLAGS)) if (cmd !== taker && flags[flag] !== undefined) usageExit(`--${flag} is for \`${taker}\` only`, undefined, "unsupported_flag");
for (const flag of ["header-file", "data-file"]) if (cmd !== "pay" && flags[flag] !== undefined) usageExit(`--${flag} is for \`pay\` only`, undefined, "unsupported_flag");
// `sell`'s own: ignored elsewhere, `pay --price 1` would look like a cap that it is not.
const SELL_FLAGS = ["price", "host", "port", "exec", "proxy", "file", "env", "facilitator", "max-per-day", "max-unpaid-per-minute", "public-url", "discoverable"];
for (const flag of SELL_FLAGS) if (cmd !== "sell" && !(flag === "env" && cmd === "ext") && !(flag === "price" && cmd === "auto") && flags[flag] !== undefined) usageExit(`--${flag} is for \`sell\` only`, undefined, "unsupported_flag");
// `ext`'s and `create`'s own (src/extend/).
for (const flag of ["command", "allow-local", "tools", "all-listed", "test"]) if (cmd !== "ext" && flags[flag] !== undefined) usageExit(`--${flag} is for \`ext\` only`, undefined, "unsupported_flag");
// A webhook's address and an alert program's arguments are `notify`'s, a server's address and a program's arguments `ext`'s.
for (const flag of ["url", "arg"]) if (!["notify", "ext"].includes(cmd) && !(flag === "url" && cmd === "auto") && flags[flag] !== undefined) usageExit(`--${flag} is for \`notify\` and \`ext\` only`, undefined, "unsupported_flag");
for (const flag of ["dir", "template"]) if (cmd !== "create" && flags[flag] !== undefined) usageExit(`--${flag} is for \`create\` only`, undefined, "unsupported_flag");
lookAtFolder(!["help", "version", "price", "research", "chains"].includes(cmd));
// In practice (asked for, or the folder pointed at says it is one) the request guard is up before anything can ask a server.
const practiceRun = process.env.SATO_AGENT_PRACTICE === "1" || (!READS_NOTHING.includes(cmd) && isPractice());
if (practiceRun) {
  process.env.SATO_AGENT_PRACTICE = "1"; // a folder that says it is practice counts like the flag
  armPracticeGuard();
}
// JSON mode (src/machine.js): the commands hand their fields to `machine`, which writes ONE document when the run ends. Whatever else
// would have been printed on standard output goes to stderr, so standard output holds that document and nothing more.
const startedAt = Date.now();
const typed = findCommand(positionals, { restore: Boolean(flags.import) });
// The job of this run (src/jobs.js): every spending command has one. `--collect` and `--give-up` speak of an earlier payment.
const takesJob = JOB_COMMANDS.includes(typed?.name) && !flags.collect && !flags["give-up"];
// The output of these ends in something that is copied or piped (a paid answer, a gift card code): their job line goes to stderr.
const endsInData = ["pay", "buy", "giftcard buy"].includes(typed?.name);
// `exchange order` keeps its own record under the job id (src/exchange/orders.js): the id has the same form as every other one.
if (flags["job-id"] !== undefined && !takesJob && typed?.name !== "exchange order") usageExit(`--job-id is for a spend: ${[...JOB_COMMANDS, "exchange order"].join(", ")}`, undefined, "unsupported_flag");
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
  ? machineMode({ words: positionals, version: VERSION, write: (text) => process.stdout.write(text), dryRun: Boolean(flags["dry-run"]), restore: Boolean(flags.import), secrets: [flags.approve], typed: process.argv.slice(2), practice: practiceRun })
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

/** What this folder had when the command started (src/carried-limits.js): no limits file yet, or limits from an older version to say once. */
let carried = { newFolder: false, lines: null };

async function main() {
  if (practiceRun && !["help", "version", "price", "research", "practice", "chains"].includes(cmd)) {
    // Said on every run. On stderr for a command whose output ends in something that is copied or piped.
    // On stderr for `mcp` too: its stdout carries the protocol.
    if (!machine) (endsInData || cmd === "mcp" ? errLine : console.log)(PRACTICE_BANNER);
    const unavailable = practiceUnavailable(cmd);
    if (unavailable) throw unavailable;
  }
  if (notGranted) throw notGranted;
  if (stoppedAtStart) throw stoppedAtStart;
  if (stoppedDryRun) errLine("The kit is stopped in this folder. This dry run signs no payment; without --dry-run the same command is refused until the owner runs `sato-agent resume`.");
  if (!READS_NOTHING.includes(cmd)) scrubWith((await import("../src/settings.js")).scrubAddress);
  if (!load) throw new UsageError(`unknown command ${shownWord(cmd)}. Run \`sato-agent help\`.`, "unknown_command");
  // Found now, said once the command is done (`sayCarried`). Only for a command that can change something: a look and a dry run write
  // no file, and nobody reads the stderr of `mcp`.
  if (!practiceRun && typed && typed.kind !== "read" && formOf(typed, positionals, flags).dry !== "same" && cmd !== "mcp" && !READS_NOTHING.includes(cmd) && !isDryRun(typed, flags["dry-run"])) {
    carried = (await import("../src/carried-limits.js")).findCarriedLimits();
  }
  // A request's headers and body from a file become the same flags before the job takes its digest of them.
  if (flags["header-file"] !== undefined || flags["data-file"] !== undefined) await (await import("../src/request-files.js")).readRequestFiles(flags);
  if (takesJob && !flags["dry-run"]) {
    // The job is its economic terms, the environment and the wallet, however they were spelled (src/jobs.js).
    let wallet = null;
    try {
      // Asked only where there is a folder: reading the seal takes the ledger's lock, which would make one.
      if (existsSync(home())) wallet = (await import("../src/wallet-choice.js")).activeSealedWallet();
    } catch {
      // a folder that cannot be read is refused by the command itself
    }
    job = startJob({ supplied: flags["job-id"], ...requestDigests(positionals, flags, { environment: isPractice() ? "practice" : "real", wallet }) });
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
  if (rows.some((r) => !job.accepts.includes(r.job_digest))) throw new Refused(jobRefusals(rows));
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
  // A signer outside the kit holds the request: there is no code of the kit's, only the signer's reference.
  // Told by its field, not its class: the class lives with the signing code, which a command that only reads never loads.
  if (err instanceof NeedsApproval && err.signer) return machine.fail(err, { extra: { needs_approval: { signer: err.signer, ref: err.ref, code: null } } });
  if (err instanceof NeedsApproval) {
    // The one-time code works for whoever holds it, so it stays out of JSON: the owner's text output is the one place that prints it.
    machine.hide(err.approval.code);
    const extra = { needs_approval: { code: null, code_withheld: true, expires_at: err.approval.expires_at, intent: err.intent, ...(err.reasons ? { reasons: err.reasons } : {}), ...(err.warnings?.length ? { warnings: err.warnings } : {}), ...(err.cost_ceiling_pct ? { cost_ceiling_pct: err.cost_ceiling_pct } : {}), ...(err.fee_line ? { fee: err.fee_line } : {}), ...(err.one_time_cost_line ? { one_time_cost: err.one_time_cost_line } : {}), ...(err.card?.length ? { card: err.card } : {}) } };
    return machine.fail(err, { extra }); // not scrubbed: the card is there to be read by the owner, and can name the recipient
  }
  return machine.fail(err, { text, code, scrub, ...ledgerSays(err) });
}

/**
 * The owner's alerts (src/notify/hook.js), after a command that can change something: it reads what was recorded and sends it, with a
 * short time limit. It runs after the output of a run that succeeded, and after the error text of one that did not. It never changes
 * the exit code, and a command that only looks, a dry run, `notify` itself and the long-running servers do not run it.
 */
async function alerts(error = null) {
  // Practice activity is never announced to the owner's real destinations.
  if (practiceRun || !typed || typed.kind === "read" || ["notify", "mcp", "sell"].includes(cmd) || notGranted || isDryRun(typed, flags["dry-run"])) return;
  try {
    const { afterCommand } = await import("../src/notify/hook.js");
    await afterCommand({ cmd: typed.name, kind: typed.kind, error, startedAt, flags });
  } catch {
    /* alerts are never a reason for a command to fail */
  }
}
/**
 * Alert settings edited outside the kit are said on stderr after a command, so an agent that runs unattended cannot go quiet without
 * a trace. Not after help, price or research, which touch none of the agent's alert files, nor mcp, whose reads are a fixed list, nor
 * a command that was turned away before it ran.
 */
async function sayAlertSettingsChanged(error = null) {
  if (!typed || notGranted || error instanceof UsageError || ["help", "version", "price", "research", "chains", "mcp"].includes(cmd)) return;
  try {
    const { loadConfig } = await import("../src/notify/config.js");
    if (loadConfig().tampered) process.stderr.write(inPractice("sato-agent: the alert settings (notify/config.json) were changed outside the kit. Nothing is sent to the destinations saved in them until the owner approves them again (`sato-agent notify status`).\n"));
  } catch {
    /* a check that cannot run is never a reason for a command to fail */
  }
}

/** A swap or bridge that stopped, told to Sato Hub once its error is on screen (src/stop-report.js). */
let stopped = null;

/** The limits an older version left, once per folder, after a command that went through. After an error the last words are its own next step. */
async function sayCarried() {
  if (carried.lines && !process.exitCode) (await import("../src/carried-limits.js")).sayCarriedLimits(carried.lines, errLine);
}

/** Every error path ends here. */
async function leave(code, err) {
  if (carried.newFolder) (await import("../src/carried-limits.js")).noCarriedLimits({ command: cmd, stopped: true });
  // Side by side: the report has its own short time limit, and neither can change what was already said.
  await Promise.all([stopped ? reportStop(stopped) : null, sayAlertSettingsChanged(err).then(() => alerts(err))]);
  process.exit(code);
}

main().then(async () => {
  announceJob(process.exitCode || endsInData ? errLine : (text) => console.log(text));
  machine?.finish(process.exitCode ?? 0);
  if (carried.newFolder) (await import("../src/carried-limits.js")).noCarriedLimits({ command: cmd });
  await sayCarried();
  await sayAlertSettingsChanged();
  await alerts();
}).catch(async (err) => {
  announceJob();
  await shadowEarlyRefusal(err).catch(() => {});
  // A swap that ended without a swap leaves one note (exit code + rule ids, nothing else), sent once
  // with the next swap quote so Sato Hub can see why the kit stopped (src/last-outcome.js).
  // A signed swap that is not confirmed yet (exit 4) leaves no note: it may still land.
  if (["swap", "bridge"].includes(cmd) && !(err instanceof Pending) && err !== notGranted && err !== stoppedAtStart) {
    const exit = err instanceof Refused ? 3 : err instanceof PlainError ? 1 : err instanceof NeedsApproval ? 5 : err instanceof UsageError ? 2 : 1;
    const rules = err instanceof Refused ? err.refusals.map((r) => r.rule) : err instanceof NeedsApproval ? (err.reason_codes ?? []) : [];
    if (typeof err?.code === "string") rules.push(err.code); // e.g. solana_swap.route_unbuildable; anything not a plain rule id is dropped
    if (!rules.length) rules.push(err instanceof UsageError ? "usage" : fallbackRule(err)); // no stop goes without an id
    if (cmd === "swap") recordSwapOutcome({ exit, rules });
    // Practice trades are not trades, and a plain usage mistake never reached Sato Hub.
    if (!practiceRun && !(err instanceof UsageError)) stopped = { action: cmd, exit, rules, chain: flags.chain, toChain: flags["to-chain"] };
  }
  // A swap stopped after Sato Hub's VERIFIED answer said a newer kit is needed: that notice is still shown (information only,
  // on stderr; it changes nothing about the refusal or the exit code). Never for an unverified answer (src/kit-update.js).
  const kitUpdate = cmd === "swap" ? lastKitUpdate() : null;
  if (kitUpdate && !flags.json && !kitUpdateShown()) errLine(clean(kitUpdateLine(kitUpdate), 1000));
  if (err instanceof Refused) {
    if (machine) failJson(err, { kitUpdate });
    else errLine(withLook(err, err.message, { unread: ledgerSays(err).unread }));
    await leave(3, err);
  }
  if (err instanceof PlainError) {
    const text = err.message.split("\n").map((l) => clean(l, 600)).join("\n"); // its own sentences, one cleaned line each (some quote Sato Hub)
    errLine(machine ? (err.says ?? text) : withLook(err, text, ledgerSays(err))); // `says`: the document's own sentence, where the text invites another try
    if (machine) failJson(err, { text });
    await leave(1, err);
  }
  if (err instanceof Pending) {
    // A perps open/close carries its whole result (close-all: every market's outcome, not only the unknown one).
    if (machine) failJson(err);
    else {
      if (Array.isArray(err.lines) && err.lines.length) console.log(err.lines.join("\n"));
      errLine(err.message);
    }
    await leave(4, err);
  }
  if (err instanceof NeedsApproval) {
    // A purchase's price card goes to stdout (it can name the order's recipient, which never goes in an error message).
    if (machine) failJson(err);
    else {
      if (err.card?.length) console.log(err.card.join("\n"));
      errLine(err.message);
    }
    await leave(5, err);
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
  await leave(err instanceof UsageError ? 2 : 1, err);
});
