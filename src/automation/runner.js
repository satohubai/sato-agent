// Running what is due. A run is an ordinary kit command, started as its own process with a fixed list of arguments (no shell),
// so every check, limit, simulation and fee a person would meet applies unchanged. Nothing here signs, and nothing here approves.
//
// One `run-due` at a time (a lock). An occurrence has an id (`auto:<rule>:<time>`); its `started` line is written before the
// command, and an id already in the run log is never run again, so a crash leaves an `unknown`, not a second spend.
//
// Two runs of one rule never overlap: a command that outlived the `run-due` that started it holds its rule back until it ends
// (`stillRunning`). A run that was started and failed can have cost network fees, so the rule waits a little before the next one
// (`failureWait`); it is not switched off unless the owner set --max-failures.
//
// A rule that runs once (a condition or an order without --repeat) has a new occurrence id at each look, so its crash guard is
// another one: before it fires, a run since it was added or last resumed that spent, or may have, switches it off instead. Its
// job id is one per arming: processes that reach the command under it meet the kit's job-id guard, and a try that finds a live
// spend of this arming on the ledger (reserved since that check) asks under that spend's id, which sends nothing: the command
// answers `existing`, or job_conflict where that try ran other words (`all` given as the amount its dry run showed). A next
// number is given only when every earlier spend of the arming on the ledger was given back or never placed.

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findCommand } from "../commands.js";
import { ledgerLines } from "../integrity.js";
import { JOB_COMMANDS } from "../jobs.js";
import { PERP_UNRESOLVED, perpOrders, unfinishedSpends, withLandings } from "../ledger.js";
import { LockTimeout, withLock } from "../store.js";
import { readStop } from "../stop.js";
import { getChain, isStableSymbol, oracleChainOf, stablesOf } from "../chains.js";
import { clean } from "../text.js";
import { Refused } from "../errors.js";
import { checkCondition } from "./conditions.js";
import { loadPolicy, tradeWarningsAsk } from "../policy.js";
import { TRADE_WARNINGS_AUTO, warningsOf } from "../swap/warnings.js";
import { ACTIONS, applyChanges, commandOf, commandText, cooldownOf, failureSpacingOf, oracleOf, retryWaitOf, spends } from "./rules.js";
import { between, parseSchedule } from "./schedule.js";
import { clearOwnLeftover, commitRules, logRun, readRules, readState, runLines, runs, saveState, TAMPERED } from "./store.js";

/** How late a scheduled run may start and still count as on time. */
export const GRACE_MS = 15 * 60_000;
export const RUN_TIMEOUT_MS = 10 * 60_000;
/** The same refusal at every look is written down once in this long. The rule is still tried at every look. */
const SAME_REFUSAL_MS = 3_600_000;
const DAY_MS = 86_400_000;
const BIN = fileURLToPath(new URL("../../bin/sato-agent.js", import.meta.url));
const iso = (ms) => new Date(ms).toISOString();

/** Run one kit command with --json in its own process: `{ exit, doc, timedOut }`. `onStart` is given its process id. */
export function spawnKit(command, { dryRun = false, timeoutMs = RUN_TIMEOUT_MS, onStart = () => {} } = {}) {
  const argv = [BIN, ...command.words, ...command.args, ...(dryRun ? ["--dry-run"] : []), "--json", ...command.positionals];
  return new Promise((resolve) => {
    // Its own process group, so a Ctrl-C meant for the daemon does not cut a send in half.
    const child = spawn(process.execPath, argv, { stdio: ["ignore", "pipe", "ignore"], detached: true, env: { ...process.env, SATO_AGENT_UNSEEN: "1" } }); // its stderr goes nowhere, and it knows (src/carried-limits.js)
    if (child.pid) onStart(child.pid);
    let out = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      if (out.length < 4_000_000) out += d;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const done = (exit) => {
      clearTimeout(timer);
      let doc = null;
      try {
        doc = JSON.parse(out);
      } catch {
        /* no document */
      }
      resolve({ exit, doc, timedOut });
    };
    child.on("error", () => done(1));
    child.on("close", (code) => done(code ?? 4));
  });
}

/** What the outside world is to a run. Tests give their own. */
export function realIo() {
  return {
    run: spawnKit,
    price: async (asset, chain) => {
      const { oraclePrice } = await import("../price.js");
      return (await oraclePrice(asset, { chain: oracleChainOf(chain) })).usd;
    },
    mid: async (market) => {
      const { hlClient } = await import("../perps/hl.js");
      const { perpsNetwork } = await import("../perps/setup.js");
      const mids = await hlClient({ network: perpsNetwork() }).allMids();
      const found = Object.keys(mids ?? {}).find((k) => k.toLowerCase() === String(market).toLowerCase());
      return Number(mids?.[found]);
    },
  };
}

/** A command that takes a job id gets the occurrence's. */
const takesJobId = (command) => JOB_COMMANDS.includes(findCommand(command.words)?.name);
const withJobId = (command, id) => (takesJobId(command) ? { ...command, args: [...command.args, `--job-id=${id}`] } : command);

const errorOf = (r) => clean(r.doc?.sato_agent?.error?.message ?? r.doc?.error?.message ?? "", 400);
// A refusal's --json document lists every reason under `refused`.
const refusalsOf = (r) => (Array.isArray(r.doc?.refused) ? r.doc.refused : []);

/** What a command said about its trade (src/swap/warnings.js), wherever its answer keeps it: a dry run, a finished trade, or a question. */
function warningsIn(doc) {
  const lists = [doc?.plan?.warnings, doc?.needs_approval?.warnings, doc?.warnings];
  const found = lists.map((l) => (Array.isArray(l) ? l.filter((w) => typeof w?.code === "string" && typeof w.message === "string") : [])).find((l) => l.length);
  return found ? { warnings: warningsOf(found) } : {};
}

/** A run that would stop for the owner's yes. When that is because the trade is flagged, the setting that ends the question is named. */
function wouldAsk(doc) {
  const { warnings = [] } = warningsIn(doc);
  const policy = loadPolicy();
  const flagged = policy?.approval !== "ask" && tradeWarningsAsk(policy) && warnings.some((w) => w.severity !== "info");
  const reasons = doc?.confirm_reasons ?? doc?.needs_approval?.reasons;
  const said = (Array.isArray(reasons) ? reasons : []).map((x) => (typeof x === "string" ? x : (x?.text ?? x?.message))).filter(Boolean);
  const why = clean((said.length ? said : flagged ? warnings.filter((w) => w.severity !== "info").map((w) => w.message) : []).join("; "), 500).replace(/\.$/, "");
  const message = flagged
    ? `Skipped: this trade is flagged, and the owner is asked about flagged trades, which a rule cannot do${why ? `. ${why}` : ""}. To let flagged trades go ahead, with each warning recorded: ${TRADE_WARNINGS_AUTO}`
    : `Skipped: this run would need the owner's approval, and a rule asks for none${why ? `. ${why}` : ""}.`;
  return { state: "needs_approval", message, ...(warnings.length ? { warnings } : {}) };
}

/** How a run ended, from what the command answered. A spend with no readable answer is unknown, never failed. */
export function outcomeOf(r, spending) {
  if (r.timedOut) return { state: "unknown", message: "The command did not finish in time and was stopped. What it did is not known: see `sato-agent history`." };
  // The same job id was asked again: the command reports what became of it and sends nothing.
  if (r.doc?.existing === true) return { state: r.exit === 0 ? "ok" : r.exit === 4 ? "unknown" : "error", existing: true, message: "This run was already made under this job id; nothing was sent again." };
  if (r.exit === 0) return { state: "ok", message: null };
  if (r.exit === 4) return { state: "unknown", message: errorOf(r) || "The outcome is not known: see `sato-agent history`." };
  if (r.exit === 5) return wouldAsk(r.doc);
  if (r.exit === 3) {
    const reasons = refusalsOf(r);
    const rules = reasons.map((x) => x?.rule).filter(Boolean);
    const why = clean(reasons.map((x) => x?.message).filter(Boolean).join("; "), 400);
    return { state: "refused", rules, message: why || errorOf(r) || rules.join(", ") || "refused" };
  }
  if (spending && !r.doc) return { state: "unknown", message: "The command ended without an answer. What it did is not known: see `sato-agent history`." };
  return { state: "error", message: errorOf(r) || `the command ended with exit ${r.exit}` };
}

const RECEIPT = ["status", "hash", "tx", "tx_hash", "signature", "order_id", "explorer"];
const receiptOf = (doc) => Object.fromEntries(RECEIPT.flatMap((k) => (["string", "number"].includes(typeof doc?.[k]) ? [[k, clean(doc[k], 200)]] : [])));

const FINISHED = ["ok", "unknown", "started"];
/** The time a job id stands for: a rebalance leg `<time>:<n>` belongs to its run. */
const occurrenceOf = (id) => id.replace(/Z:\d+$/, "Z");

/** An amount plus Sato Hub's fee at `bps`; the amount alone where no rate is stated. */
function withFee(usd, bps) {
  const rate = Number(bps);
  return usd + (Number.isFinite(rate) && rate > 0 ? (usd * rate) / 10_000 : 0);
}

/** How many of this rule's swaps and bridges in the last 24 hours have no fee on their ledger row, so are counted without one. */
export function spendsWithoutFee(ruleId, now, rows = ledgerLines().rows) {
  return ledgerUse(rows, ruleId).filter((u) => u.feeMissing && (u.open || now - u.at < DAY_MS)).length;
}

/**
 * What the ledger shows this rule put to work: its rows carry the job id of the occurrence (`auto:<rule>:<time>[:leg]`). The
 * ledger is chained and sealed, so a cap is counted from it. Returns `[{ id, usd, at, live, open }]`; `live` is false for a
 * spend that was given back, and `open` is true while its outcome is not known (src/ledger.js unfinishedSpends).
 */
function ledgerUse(lines, ruleId) {
  const rows = withLandings(lines);
  const prefix = `auto:${ruleId}:`;
  const ours = (r) => typeof r?.job_id === "string" && r.job_id.startsWith(prefix);
  const failed = new Set(rows.filter((r) => r?.status === "failed").map((r) => r.id));
  const unfinished = new Set(unfinishedSpends({ rows }).map((o) => o.id));
  // A swap or bridge row holds Sato Hub's rate beside `usd`, so a past run counts the way the run being checked does.
  const spends = rows
    .filter((r) => ours(r) && r.kind !== "perp" && r.status === "submitted")
    .map((r) => {
      const live = !failed.has(r.id);
      const feeMissing = live && (r.kind === "swap" || r.kind === "bridge") && !Number.isInteger(r.sato_fee_bps);
      return { id: r.job_id, usd: live ? withFee(Number(r.usd) || 0, r.sato_fee_bps) : 0, at: Date.parse(r.ts), live, open: live && unfinished.has(r.id), feeMissing };
    });
  // A closing order only reduces a position. An order the venue never took opened nothing.
  const orders = perpOrders({ rows })
    .filter(ours)
    .map((o) => {
      const unplaced = ["rejected", "never_placed", "released"].includes(o.status);
      const opened = typeof o.opened_notional_usd === "number" ? o.opened_notional_usd : unplaced ? 0 : Number(o.notional_usd) || 0;
      return { id: o.job_id, usd: o.reduce_only === true ? 0 : opened, at: Date.parse(o.reserved_at), live: o.status !== "released", open: PERP_UNRESOLVED.includes(o.status), unplaced };
    });
  return [...spends, ...orders];
}

const logged = (past, ruleId) => past.filter((r) => r.rule === ruleId && FINISHED.includes(r.state));
/** The job id a logged run spent under: its own id, except for a rule that runs once. */
const jobOf = (r) => r.job_id ?? r.id;

/** A rule that runs once each time the owner arms it: a condition or an order without --repeat. */
export const firesOnce = (rule) => !rule.schedule && !rule.repeat;
/** The job ids of one arming start with this. It is armed when added, and again by `auto resume`. */
const armingOf = (rule) => `auto:${rule.id}:once:${rule.armed_at ?? rule.created_at}`;

/**
 * The run of a rule that runs once which spent, or may have, since it was armed: from the run log, or from the ledger (a
 * command that outlived its `run-due` still reserves there, whatever the log says). `{ how, at }`, or null.
 */
export function earlierRun(rule, past, rows = ledgerLines().rows) {
  const arming = armingOf(rule);
  const since = Date.parse(rule.armed_at ?? rule.created_at);
  const thisArming = (id, at) => String(id).startsWith(arming) || at >= since;
  const run = logged(past, rule.id).find((r) => thisArming(jobOf(r), Date.parse(r.at)));
  if (run) return { how: run.state === "ok" ? "it ran" : "a run was started and its end is not known", at: run.at };
  const spend = ledgerUse(rows, rule.id).find((u) => u.live && !u.unplaced && thisArming(u.id, u.at));
  return spend ? { how: "the ledger has its spend", at: Number.isFinite(spend.at) ? iso(spend.at) : "a time not on record" } : null;
}

/**
 * The job id a rule that runs once spends under: the same for every try since it was armed. A spend of this arming that is
 * live on the ledger (another process may have reserved it since `spent` looked) keeps its id, so the command finds it and
 * sends nothing. A try given back or never placed used its id up, so the next one has the next number.
 */
function onceJobId(rule, rows = ledgerLines().rows) {
  const base = armingOf(rule);
  const ofArming = (id) => id === base || id?.startsWith(`${base}:`);
  const live = ledgerUse(rows, rule.id).find((u) => u.live && !u.unplaced && ofArming(u.id));
  if (live) return live.id;
  const used = new Set(rows.map((r) => r?.job_id).filter(ofArming));
  return used.size ? `${base}:${used.size + 1}` : base;
}

/**
 * USD this rule put to work in the last 24 hours, from the ledger, plus its unfinished spends of any age (counted until
 * resolved, as in the wallet's limits). The run log only adds an occurrence the ledger says nothing about (a run that ended
 * before it reserved), so editing the log never lowers the total. `except`: the run being made now.
 */
export function usdInDay(past, ruleId, now, except = null, rows = ledgerLines().rows) {
  const used = ledgerUse(rows, ruleId);
  const known = new Set(used.map((u) => u.id));
  const inDay = (at) => now - at < DAY_MS;
  const fromLedger = used.filter((u) => u.id !== except && (u.open || inDay(u.at))).reduce((sum, u) => sum + u.usd, 0);
  return logged(past, ruleId)
    .filter((r) => !known.has(jobOf(r)) && jobOf(r) !== except && inDay(Date.parse(r.at)))
    .reduce((sum, r) => sum + (Number(r.usd) || 0), fromLedger);
}

/** The runs this rule made: each time it spent (from the ledger) or ran (from the log), counted once. */
export function countedRuns(past, ruleId, rows = ledgerLines().rows) {
  const made = new Set(ledgerUse(rows, ruleId).filter((u) => u.live).map((u) => occurrenceOf(u.id)));
  for (const r of logged(past, ruleId)) if (!r.leg_of) made.add(occurrenceOf(jobOf(r)));
  return made.size;
}

/** The command's declared amount plus the fee it says it takes, or null when it does not say. */
function declaredUsd(doc) {
  const usd = doc?.usd_held_to_limits ?? (doc?.unpriced ? null : doc?.usd) ?? doc?.terms?.usd ?? (doc?.free ? 0 : null);
  const n = usd === null || usd === undefined ? NaN : Number(usd);
  return Number.isFinite(n) && n >= 0 ? withFee(n, doc?.sato_fee?.bps) : null;
}

/** The most this run may pay under the rule's own caps, or null when the rule has no USD cap. */
function capLeft(rule, past, now, id) {
  const { max_usd_per_run: perRun, max_usd_per_day: perDay } = rule.caps;
  const left = perDay === null ? null : Math.floor((perDay - usdInDay(past, rule.id, now, id)) * 1e6) / 1e6;
  const caps = [perRun, left].filter((x) => x !== null);
  return caps.length ? Math.min(...caps) : null;
}

/**
 * A paid request other than GET or HEAD has no price until it is sent, and its dry run sends nothing: its caps reach it only as
 * --max-price, on the dry run too. Null: not such a request, or the rule has no USD cap.
 */
function unpricedCap(rule, past, now, id) {
  if (rule.action.do !== "pay" || ["GET", "HEAD"].includes(String(rule.action.args.method ?? "GET").toUpperCase())) return null;
  return capLeft(rule, past, now, id);
}

/**
 * A USD cap checked on a dry run does not bound the command that follows. So a payment is given the cap as --max-price, and a
 * swap or send of `all` is run for the amount the dry run showed: what arrives in between is not swept along.
 * `{ command }`, or `{ state, message }` when the dry run did not say how much `all` is.
 */
function heldToPreview(rule, command, doc, atMost) {
  if (rule.action.do === "pay") {
    if (atMost === null || command.args.some((a) => a.startsWith("--max-price="))) return { command };
    return { command: { ...command, args: [...command.args, `--max-price=${atMost}`] } };
  }
  if (!command.args.some((a) => /^--amount=all$/i.test(a))) return { command };
  const amount = String(doc?.sell?.amount ?? doc?.amount ?? "");
  if (!/^\d+(\.\d+)?$/.test(amount) || !(Number(amount) > 0)) return { state: "refused", message: "The dry run did not say how much `all` is, and the rule has a USD cap, so it did not run." };
  return { command: { ...command, args: command.args.map((a) => (/^--amount=all$/i.test(a) ? `--amount=${amount}` : a)) } };
}

/**
 * Before the command: its dry run (so a run that would be refused or need approval never starts), and the rule's USD caps.
 * `{ usd }` to go ahead (with `command` when a price cap was added to it, and what the dry run warned of), or
 * `{ state, message, rules }` to record instead.
 */
async function preflight(rule, command, { id, io, past, now }) {
  const action = ACTIONS[rule.action.do];
  if (!action.spends) return { usd: 0 };
  const { max_usd_per_run: perRun, max_usd_per_day: perDay } = rule.caps;
  const atMost = unpricedCap(rule, past, now, id);
  if (atMost !== null && !(atMost > 0)) return { state: "capped", message: `The rule's cap of $${perDay} in 24 hours is used up, so it did not run.` };
  const asked = atMost === null ? command : { ...command, args: [...command.args, `--max-price=${atMost}`] };
  let usd = null;
  let doc = null;
  if (action.dry) {
    const dry = await io.run(asked, { dryRun: true });
    if (dry.exit !== 0) return outcomeOf(dry, false);
    if (dry.doc?.would_need_approval) return wouldAsk(dry.doc);
    usd = declaredUsd(dry.doc) ?? atMost; // unpriced: the most it may pay is what the caps are held to
    doc = dry.doc;
  } else if (action.reduces) {
    // Closing only reduces a position.
    usd = 0;
  } else if (perRun !== null || perDay !== null) {
    let mid = NaN;
    try {
      mid = await io.mid(rule.action.args.market);
    } catch {
      /* unknown */
    }
    if (mid > 0) usd = Number(rule.action.args.size) * mid;
  }
  const told = warningsIn(doc);
  if (perRun === null && perDay === null) return { usd, ...told };
  if (usd === null) return { state: "refused", message: "What this run would spend in USD is not known, and the rule has a USD cap, so it did not run." };
  if (perRun !== null && usd > perRun + 1e-9) return { state: "capped", message: `This run is $${usd.toFixed(2)}, over the rule's cap of $${perRun} a run.` };
  const spent = usdInDay(past, rule.id, now, id);
  if (perDay !== null && spent + usd > perDay + 1e-9) return { state: "capped", message: `The rule has used $${spent.toFixed(2)} in the last 24 hours and this run is $${usd.toFixed(2)}, over its cap of $${perDay}.` };
  const real = heldToPreview(rule, asked, doc, capLeft(rule, past, now, id));
  if (real.state) return real;
  return { usd, ...told, ...(real.command === command ? {} : { command: real.command }) };
}

// The market not meeting the price bound, a cap and a stop are not failures of the rule.
const isFailure = (line) => !["ok", "capped", "stopped", "missed"].includes(line.state) && !line.rules?.some((x) => x === "price_bound" || x === "kit_stopped");

/**
 * After a command that was started and failed: the time before which this rule is not tried again, since each try can cost network
 * fees. A run refused by its dry run was never started, costs nothing and waits for nothing.
 */
function failureWait(rule, line, at) {
  if (!spends(rule) || !isFailure(line)) return {};
  const failed_runs = (readState().rules[rule.id]?.failed_runs ?? 0) + 1;
  const wait = retryWaitOf(rule, failed_runs);
  return wait > 0 ? { retry_at: iso(at + wait) } : {};
}

/** The same thing said again: state, rules and words alike, whatever the figures in them. */
const wordsOf = (line) => JSON.stringify([line.state, line.command, line.rules ?? null, String(line.message).replace(/[\d.,]+/g, "#")]);
const sameWords = (a, b) => wordsOf(a) === wordsOf(b);

const STILL_RUNNING = "an earlier run of this rule has not ended";
/** Is a command of this rule, started by a `run-due` that is gone, perhaps still at work? */
function stillRunning(rule, now) {
  const last = new Map();
  for (const l of runLines()) if (l.rule === rule.id) last.set(l.id, { ...last.get(l.id), ...l });
  return [...last.values()].some((r) => {
    if (r.state !== "started" || now - Date.parse(r.at) >= 2 * RUN_TIMEOUT_MS) return false;
    if (!r.pid) return now - Date.parse(r.at) < RUN_TIMEOUT_MS;
    if (r.pid === process.pid) return false;
    try {
      process.kill(r.pid, 0);
      return true;
    } catch (err) {
      return err.code === "EPERM";
    }
  });
}

/**
 * One command of a rule, under the id `id`, spending under `jobId` (the same, except for a rule that runs once). Returns the
 * run as recorded, or null when that id has already been run.
 */
async function runOne(rule, id, command, shown, { io, now, clock = () => now, extra = {}, jobId = id }) {
  const past = runs(runLines(), { running: null });
  if (past.some((r) => r.id === id)) return null;
  const base = { id, rule: rule.id, at: iso(now), command: shown, ...(jobId !== id && takesJobId(command) ? { job_id: jobId } : {}), ...extra };
  // The ledger already has this occurrence's job (the run log lost its line): the command answers `existing` and sends nothing,
  // so its checks are not asked again.
  const made = takesJobId(command) ? ledgerUse(ledgerLines().rows, rule.id).find((u) => u.id === jobId) : null;
  const before = made ? { usd: made.usd } : await preflight(rule, command, { id: jobId, io, past, now });
  if (before.state) {
    const line = { ...base, ...before };
    // A condition that stays met, or a rule that runs every few seconds, would write (and alert) the same refusal at every look.
    const last = past.filter((r) => r.rule === rule.id && r.state !== "missed").at(-1);
    if (last && sameWords(last, line) && now - Date.parse(last.at) < SAME_REFUSAL_MS) return { ...line, repeated: true };
    logRun(line);
    return line;
  }
  // A stop given while the dry run was reading.
  if (readStop().stopped) return { ...base, state: "stopped", message: "The kit is stopped." };
  const started = { ...base, state: "started", usd: before.usd, ...(before.warnings ? { warnings: before.warnings } : {}) };
  logRun(started);
  const onStart = (pid) => logRun({ id, rule: rule.id, pid }); // for `stillRunning`, should this process end first
  const r = await io.run(withJobId(before.command ?? command, jobId), { dryRun: false, onStart });
  const end = { ...warningsIn(r.doc), ...outcomeOf(r, spends(rule)) };
  const ended = { ...started, ...end };
  const line = { ...ended, ...failureWait(rule, ended, clock()), receipt: receiptOf(r.doc), finished_at: iso(Math.max(now, Date.now())) };
  logRun(line);
  return line;
}

const disable = (rule, reason, now) =>
  commitRules((rules) => rules.map((x) => (x.id === rule.id ? { ...x, enabled: false, disabled_reason: reason, pending: null } : x)), { status: "disabled", rule: rule.id, reason }, { now });

/** Count a finished run: failures in a row, the wait after one, and off when the owner set --max-failures and this is the last one allowed. */
function settle(rule, line, now) {
  if (line?.state === "ok") return void saveState(rule.id, { failures: 0, failed_runs: 0, retry_at: undefined, failure_counted_at: undefined });
  if (!line || !isFailure(line)) return;
  const was = readState().rules[rule.id] ?? {};
  // An old rule whose looks are now closer together than its --max-failures was set for: at most one failure an hour counts toward it.
  const last = was.failure_counted_at ? Date.parse(was.failure_counted_at) : NaN;
  if (now - last < failureSpacingOf(rule, typedOn(rule))) {
    if (line.finished_at) saveState(rule.id, { failed_runs: (was.failed_runs ?? 0) + 1, retry_at: line.retry_at });
    return;
  }
  const failures = (was.failures ?? 0) + 1;
  saveState(rule.id, { failures, failure_counted_at: iso(now), ...(line.finished_at ? { failed_runs: (was.failed_runs ?? 0) + 1, retry_at: line.retry_at } : {}) });
  if (rule.max_failures != null && failures >= rule.max_failures) disable(rule, `${failures} failures in a row; the last: ${clean(line.message ?? line.state, 200)}`, now);
}

/** A widening the owner approved in a kit up to v0.7.4 may still be waiting its 24 hours. Nothing waits any more: it applies now, unless the kit was stopped in between. */
function applyPending(rule, now) {
  const p = rule.pending;
  if (!p) return rule;
  const stopped = ledgerLines().rows.some((r) => r?.kind === "stop" && r.status === "stopped" && r.ts > p.queued_at);
  const next = stopped ? { ...rule, pending: null } : { ...applyChanges(rule, p.changes, now), pending: null };
  commitRules((rules) => rules.map((x) => (x.id === rule.id ? next : x)), { status: stopped ? "raise_dropped" : "raise_applied", rule: rule.id }, { now });
  return next;
}

/** Which scheduled times are due: `{ run, missed, cursor }`. */
export function dueTimes(rule, cursor, now) {
  const spec = parseSchedule(rule.schedule);
  const anchor = Date.parse(rule.created_at);
  const from = cursor ?? (spec.kind === "every" ? anchor - 1 : anchor);
  const due = between(spec, from, now, anchor);
  if (!due) return { run: null, missed: null, cursor: from };
  const run = now - due.last <= GRACE_MS || rule.missed === "run_one" ? due.last : null;
  const count = due.count - (run === null ? 0 : 1);
  return { run, missed: count > 0 ? { count, from: due.first, to: run === null ? due.last : null } : null, cursor: due.last };
}

/** The swaps that bring a rebalance rule's holdings back to their weights, or why there are none. */
export async function rebalanceLegs(rule, { io }) {
  const { chain, weights, drift_pct, max_swaps, keep_gas_usd, slippage_bps } = rule.rebalance;
  const r = await io.run({ words: ["balance"], args: [], positionals: [] });
  const row = r.exit === 0 ? r.doc?.[chain] : null;
  if (!row || row.error) return { unread: `the balances on ${chain} could not be read${row?.error ? `: ${clean(row.error, 160)}` : ""}` };
  const native = getChain(chain).native.symbol.toUpperCase();
  const value = {};
  const price = {};
  for (const symbol of Object.keys(weights)) {
    const held = row[symbol.toLowerCase()];
    const amount = held === undefined || held === "" ? NaN : Number(held);
    if (!Number.isFinite(amount)) return { unread: `the ${symbol} balance on ${chain} could not be read` };
    if (isStableSymbol(chain, symbol)) price[symbol] = 1;
    else {
      try {
        price[symbol] = Number(await io.price(oracleOf(chain, symbol), chain));
      } catch (err) {
        return { unread: `no independent price of ${symbol}: ${clean(err.message, 160)}` };
      }
      if (!(price[symbol] > 0)) return { unread: `no independent price of ${symbol}` };
    }
    value[symbol] = amount * price[symbol];
    if (symbol === native) value[symbol] = Math.max(0, value[symbol] - keep_gas_usd);
  }
  const total = Object.values(value).reduce((a, b) => a + b, 0);
  if (!(total >= 1)) return { legs: [], total };
  const off = Object.keys(weights).map((symbol) => ({ symbol, diff: value[symbol] - (total * weights[symbol]) / 100 }));
  if (!off.some((o) => (Math.abs(o.diff) / total) * 100 > drift_pct)) return { legs: [], total };

  // Every leg goes through the first stablecoin of the chain that is in the weights: sells first, then buys.
  const stable = stablesOf(chain).map(([s]) => s.toUpperCase()).find((s) => s in weights) ?? stablesOf(chain)[0][0].toUpperCase();
  const floor = (n, places) => (Math.floor(n * 10 ** places) / 10 ** places).toFixed(places).replace(/\.?0+$/, "");
  const leg = (from, to, usd) => ({ chain, from, to, amount: floor(usd / (price[from] ?? 1), isStableSymbol(chain, from) ? 2 : 6), ...(slippage_bps ? { "slippage-bps": slippage_bps } : {}) });
  const moves = off.filter((o) => o.symbol !== stable && Math.abs(o.diff) >= 1);
  const legs = [
    ...moves.filter((o) => o.diff > 0).sort((a, b) => b.diff - a.diff).map((o) => leg(o.symbol, stable, o.diff)),
    ...moves.filter((o) => o.diff < 0).sort((a, b) => a.diff - b.diff).map((o) => leg(stable, o.symbol, -o.diff)),
  ].slice(0, max_swaps ?? undefined);
  return { legs, total };
}

async function runScheduled(rule, at, ctx) {
  const id = `auto:${rule.id}:${iso(at)}`;
  if (rule.type !== "rebalance") {
    const line = await runOne(rule, id, commandOf(rule), commandText(rule), ctx);
    settle(rule, line, ctx.now);
    return line ? [line] : [];
  }
  const past = runs(runLines());
  if (past.some((r) => r.id === id || r.id.startsWith(`${id}:`))) return [];
  const plan = await rebalanceLegs(rule, ctx);
  if (plan.unread || !plan.legs.length) {
    const line = { id, rule: rule.id, at: iso(ctx.now), state: plan.unread ? "error" : "ok", usd: 0, message: plan.unread ?? "Within the drift threshold: nothing to do." };
    // A check that found nothing to do is not one of the rule's runs.
    logRun(plan.unread ? line : { ...line, leg_of: id });
    settle(rule, line, ctx.now);
    return [line];
  }
  const done = [];
  for (const [i, args] of plan.legs.entries()) {
    const line = await runOne(rule, `${id}:${i + 1}`, commandOf(rule, args), commandText(rule, args), { ...ctx, extra: i ? { leg_of: id } : {} });
    if (!line) break;
    done.push(line);
    settle(rule, line, ctx.now);
    // A leg that did not go through leaves the later ones wrong: they wait for the next look.
    if (line.state !== "ok") break;
  }
  return done;
}

/** The flags the ledger shows the owner set on a rule of an older kit, whose own values then stay (rules.js oldDefaults). */
export const typedOn = (rule, rows = null) =>
  rule.format ? [] : (rows ?? ledgerLines().rows).filter((r) => r?.kind === "automation" && r.changes && (r.rule === rule.id || r.rules?.includes?.(rule.id))).flatMap((r) => Object.keys(r.changes));

/** The time before which this rule does nothing: the wait after a failed run, or a condition's cooldown. 0: none. */
export function notBefore(rule, state) {
  const cooled = !rule.schedule && state.fired_at ? Date.parse(state.fired_at) + cooldownOf(rule, typedOn(rule)) : 0;
  return Math.max(cooled, state.retry_at ? Date.parse(state.retry_at) : 0);
}

async function runTriggered(rule, state, ctx) {
  const { now } = ctx;
  const seen = await checkCondition(rule.when, { io: ctx.io, state, now });
  saveState(rule.id, { ...seen.patch, last_check: { at: iso(now), met: seen.met, observed: seen.observed, note: seen.note ?? null } });
  if (!seen.met) return [];
  saveState(rule.id, { fired_at: iso(now) });
  const id = `auto:${rule.id}:${iso(now)}`;
  const line = await runOne(rule, id, commandOf(rule), commandText(rule), { ...ctx, jobId: rule.repeat ? id : onceJobId(rule) });
  if (!line) return [];
  if (rule.repeat) {
    settle(rule, line, now);
    return [line];
  }
  try {
    settle(rule, line, now);
    if (line.state === "ok" || line.state === "unknown") disable(rule, line.state === "ok" ? "done: it ran once" : "its one run ended unknown; see `sato-agent history`", now);
  } catch (err) {
    // The run is on record, so the next look finds it and switches the rule off (`spent`).
    return [{ ...line, message: line.message ?? clean(`The rule could not be updated after its run: ${err.message}`, 400) }];
  }
  return [line];
}

/** Why a rule will not run whatever its condition, or null. */
function spent(rule, past, now) {
  if (rule.expires_at && now >= Date.parse(rule.expires_at)) return "expired";
  if (rule.caps.max_runs !== null && countedRuns(past, rule.id) >= rule.caps.max_runs) return `done: ${rule.caps.max_runs} runs made`;
  const earlier = firesOnce(rule) ? earlierRun(rule, past) : null;
  if (earlier) return `fired: ${earlier.how} (${earlier.at}), so it does not fire again; see \`sato-agent history\``;
  return null;
}

/** What `run-due` would do now. Reads; runs nothing and writes nothing. */
async function dryRun(rules, { io, now }) {
  const state = readState().rules;
  const past = runs(runLines());
  const out = [];
  for (const rule of rules.filter((r) => r.enabled && !r.paused)) {
    const s = state[rule.id] ?? {};
    const over = spent(rule, past, now);
    if (over) out.push({ rule: rule.id, would: "switch_off", reason: over });
    else if (notBefore(rule, s) > now) out.push({ rule: rule.id, would: "wait", reason: `not before ${iso(notBefore(rule, s))}`, commands: [] });
    else if (stillRunning(rule, now)) out.push({ rule: rule.id, would: "wait", reason: STILL_RUNNING, commands: [] });
    else if (rule.schedule) {
      const due = dueTimes(rule, s.cursor, now);
      if (due.run === null && !due.missed) continue;
      const row = { rule: rule.id, would: due.run === null ? "record_missed" : "run", occurrence: due.run === null ? null : iso(due.run), missed: due.missed?.count ?? 0 };
      if (due.run !== null && rule.type === "rebalance") {
        const plan = await rebalanceLegs(rule, { io });
        row.commands = (plan.legs ?? []).map((args) => commandText(rule, args));
        if (plan.unread) row.reason = plan.unread;
      } else if (due.run !== null) row.commands = [commandText(rule)];
      out.push(row);
    } else {
      const seen = await checkCondition(rule.when, { io, state: s, now });
      out.push({ rule: rule.id, would: seen.met ? "run" : "wait", observed: seen.observed, reason: seen.note ?? null, commands: seen.met ? [commandText(rule)] : [] });
    }
  }
  return out;
}

/**
 * Run what is due, once. `{ stopped, busy, runs }`, or with `dry` `{ due }`. `clock` gives the time in milliseconds.
 */
export async function runDue({ io = realIo(), clock = Date.now, dry = false } = {}) {
  const stop = readStop();
  if (stop.stopped) return { stopped: stop.since ?? true, busy: false, runs: [] };
  const read = readRules();
  if (read.tampered) throw new Refused([{ rule: "automation_tampered", message: TAMPERED }]);
  if (dry) return { stopped: false, busy: false, due: await dryRun(read.rules, { io, now: clock() }) };
  if (!read.rules.some((r) => r.enabled && !r.paused)) return { stopped: false, busy: false, runs: [] };
  try {
    clearOwnLeftover("automation-run");
    return await withLock(
      async () => {
        const done = [];
        for (const listed of read.rules) {
          if (readStop().stopped) break;
          // Read again: a rule paused or removed while an earlier one ran does not run.
          let rule = readRules().rules.find((r) => r.id === listed.id);
          if (!rule?.enabled || rule.paused) continue;
          const now = clock();
          rule = applyPending(rule, now);
          const over = spent(rule, runs(runLines()), now);
          if (over) {
            disable(rule, over, now);
            continue;
          }
          const state = readState().rules[rule.id] ?? {};
          // The schedule is left where it is, so the time that falls due while a rule waits is met, or recorded as missed, after it.
          if (notBefore(rule, state) > now || stillRunning(rule, now)) continue;
          if (!rule.schedule) {
            done.push(...(await runTriggered(rule, state, { io, now, clock })));
            continue;
          }
          const due = dueTimes(rule, state.cursor, now);
          if (due.run === null && !due.missed) continue;
          if (due.missed) logRun({ id: `auto:${rule.id}:missed:${iso(due.missed.from)}`, rule: rule.id, at: iso(now), state: "missed", count: due.missed.count, from: iso(due.missed.from) });
          // The schedule moves on before the command starts, so a crash never brings the same time round again.
          saveState(rule.id, { cursor: due.cursor });
          if (due.run !== null) done.push(...(await runScheduled(rule, due.run, { io, now, clock })));
        }
        return { stopped: false, busy: false, runs: done };
      },
      { name: "automation-run", waitMs: 100 },
    );
  } catch (err) {
    if (err instanceof LockTimeout && err.lock === "automation-run") return { stopped: false, busy: true, runs: [] };
    throw err;
  }
}
