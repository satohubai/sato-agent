// `sato-agent auto …`: rules that run kit commands on a schedule or a condition (docs/automation.md).
//
// Creating, resuming or widening a rule is the owner's, with the same one-time code as the kit's other owner actions.
// Every change applies at once. Pausing, narrowing and removing need no approval.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { flags, out, say } from "../cli/io.js";
import { PlainError, Refused, UsageError } from "../errors.js";
import { sha256 } from "../integrity.js";
import { LockTimeout, paths, withLock } from "../store.js";
import { readStop, stopLine, stopRefusals, stopShown } from "../stop.js";
import { warningLines } from "../swap/warnings.js";
import { clean } from "../text.js";
import { ACTIONS, applies, applyChanges, buildRule, changesOf, commandText, describe, duration, expiryAt, hiddenParts, maxRulesOf, moreThan, oldDefaults, SET_FLAGS, shownUrl, span, spends, TYPES } from "./rules.js";
import { countedRuns, dueTimes, earlierRun, firesOnce, notBefore, runDue, spendsWithoutFee, typedOn, usdInDay } from "./runner.js";
import { next, parseSchedule } from "./schedule.js";
import { clearOwnLeftover, commitRules, dropState, readRules, readState, runLines, runs, saveState, TAMPERED } from "./store.js";

/** How often `auto daemon` looks when neither the owner (`--every`) nor a rule's schedule asks for more. */
const LOOK_MS = 60_000;
const iso = (ms) => new Date(ms).toISOString();

/** Is a run in progress right now? Its `started` line is not an interrupted one. */
function running() {
  try {
    const pid = Number(readFileSync(paths.lock("automation-run"), "utf8").split(" ")[0]);
    process.kill(pid, 0);
    return pid !== process.pid; // a leftover that happens to carry our own number
  } catch (err) {
    return err.code === "EPERM";
  }
}

function history(ruleId = null) {
  const lines = runLines().filter((l) => !ruleId || l.rule === ruleId);
  const live = running() ? new Set(lines.map((l) => l.id)) : null;
  return runs(lines, { running: live });
}

/** A rule as it may be shown: what follows `?` in a link, and a request body, are left out. */
function shownRule(rule) {
  const r = structuredClone(rule);
  if (r.action?.args?.url) r.action.args.url = shownUrl(r.action.args.url);
  if (r.action?.args?.data !== undefined) r.action.args.data = "…";
  return r;
}

const statusOf = (rule) => (!rule.enabled ? `off: ${rule.disabled_reason ?? "switched off"}` : rule.paused ? "paused" : "on");

/** When it next runs: a time, "now", or the words for a condition. null: it will not. */
function nextOf(rule, state, now) {
  if (!rule.enabled || rule.paused) return null;
  if (rule.expires_at && now >= Date.parse(rule.expires_at)) return null;
  const after = notBefore(rule, state);
  if (rule.schedule) {
    const due = dueTimes(rule, state.cursor, now);
    if (due.run !== null) return after > now ? { at: iso(after), due: false } : { at: iso(due.run), due: true };
    const at = next(parseSchedule(rule.schedule), Math.max(now, due.cursor, after), Date.parse(rule.created_at));
    return at === null || (rule.expires_at && at >= Date.parse(rule.expires_at)) ? null : { at: iso(at), due: false };
  }
  return { at: after > now ? iso(after) : null, due: false, when: `${rule.when.kind}${rule.when.asset ? ` ${rule.when.asset} ${rule.when.side} ${rule.when.level}` : ""}` };
}

function view(rule, state, past, now) {
  const mine = past.filter((r) => r.rule === rule.id);
  return {
    ...shownRule(rule),
    status: statusOf(rule),
    command: commandText(rule),
    next: nextOf(rule, state, now),
    runs_counted: countedRuns(past, rule.id),
    failures_in_a_row: state.failures ?? 0,
    retry_at: state.retry_at && Date.parse(state.retry_at) > now ? state.retry_at : null, // the wait after a failed run
    caps_maybe_not_yours: oldDefaults(rule, typedOn(rule)).unsure, // saved by a kit up to v0.7.4: see `unsureLine`
    usd_last_24h: Math.round(usdInDay(past, rule.id, now) * 100) / 100, // the figure the daily cap is counted from
    last_run: mine.at(-1) ?? null,
    last_check: state.last_check ?? null,
  };
}

const nextText = (n) => (!n ? "will not run" : n.due ? "due now" : n.when ? `when ${n.when}${n.at ? ` (not before ${n.at})` : ""}` : n.at);
const listLine = (v) => `${v.id}  ${v.type}${v.name ? `  "${clean(v.name, 60)}"` : ""}  ${clean(v.status, 120)}  next: ${nextText(v.next)}${v.retry_at ? ` (waiting after a failed run; ${v.failures_in_a_row} failure${v.failures_in_a_row === 1 ? "" : "s"} in a row)` : ""}\n  ${clean(v.command, 600)}`;
const runLine = (r) => `${r.at}  ${r.rule}  ${r.state}${r.usd ? `  $${Number(r.usd).toFixed(2)}` : ""}${r.state === "missed" ? `  ${r.count} run${r.count === 1 ? "" : "s"} since ${r.from}` : ""}${r.message ? `  ${clean(r.message, 700)}` : ""}${r.retry_at ? `  The rule stays on; its next try is not before ${r.retry_at}.` : ""}${(r.state === "needs_approval" ? [] : warningLines(r.warnings)).map((l) => `\n    ${clean(l, 700)}`).join("")}`;

/** An older kit saved its own caps in the same place as the owner's, so one that holds the same number is kept, and said. */
const unsureLine = (id, unsure) =>
  `This rule was saved by an older version, which did not record whether you chose ${unsure.map((f) => `--${f}`).join(", ")} or it filled ${unsure.length === 1 ? "that" : "those"} in. ${unsure.length === 1 ? "It is" : "They are"} kept. To take ${unsure.length === 1 ? "it" : "them"} off: sato-agent auto set ${id} ${unsure.map((f) => `--${f} none`).join(" ")}`;

/** Said where the state of the whole thing matters. */
function warnings(read) {
  const stop = stopShown();
  return [...(read.tampered ? [TAMPERED] : []), ...(stop ? [`Nothing runs: ${stopLine(stop)}`] : [])];
}

function ruleById(rules, id) {
  if (!id) throw new UsageError("this command takes a rule's id (`sato-agent auto list` shows them)");
  const rule = rules.find((r) => r.id === id);
  if (!rule) throw new UsageError("there is no rule with that id (`sato-agent auto list` shows them)");
  return rule;
}

const definitionSha = ({ enabled: _e, paused: _p, disabled_reason: _d, pending: _q, ...rest }) => sha256(JSON.stringify(rest));

async function authorize(intent, card) {
  const { authorizeOwner } = await import("../cli/sign.js");
  await authorizeOwner(intent, card);
}

async function add(type) {
  if (!type || !TYPES.includes(type)) throw new UsageError(`auto add <${TYPES.join("|")}> (docs/automation.md has an example of each)`);
  const def = buildRule(type, flags);
  const now = Date.now();
  const expires = expiryAt(def.caps.expires, now);
  if (expires && Date.parse(expires) <= now) throw new UsageError("--expires is in the past");
  if (spends(def)) {
    const { loadPolicy } = await import("../policy.js");
    if (loadPolicy({ now })?.approval === "ask") {
      throw new Refused([{ rule: "approval_mode_ask", message: "the owner has this wallet ask before every spend, so a rule that spends could never run by itself. Nothing was added. The owner can change that with `sato-agent policy set --approval auto`", limit: "auto", observed: "ask" }]);
    }
  }
  const { grantProblem } = await import("../grants.js");
  const { modulesFor } = await import("../modules.js");
  const problem = await grantProblem(modulesFor(ACTIONS[def.action.do].words, {}));
  if (problem) throw new Refused([problem]);

  const lines = describe(def);
  const commands = def.type === "rebalance" ? [] : [commandText(def)];
  if (flags["dry-run"]) {
    return out(`DRY RUN: nothing was added.\n${lines.join("\n")}\nAdding it for real needs the owner's approval.`, { dry_run: true, would_need_approval: true, rule: shownRule(def), plain: lines, commands });
  }
  const { sealedWallet } = await import("../integrity.js");
  if (!sealedWallet()) throw new PlainError("this folder has no sealed wallet: run `sato-agent init` first. Nothing was added.");
  const { rules: have, maxRules } = readRules();
  if (maxRules !== null && have.length >= maxRules) throw new PlainError(`there are already ${have.length} rules and the owner allows ${maxRules}: remove one, or the owner changes it with \`sato-agent auto set all --max-rules <n|none>\``);
  await authorize({ cmd: "auto add", rule: def }, ["A rule that will run with no further approval, inside the wallet's limits:", ...lines.map((l) => `  ${l}`)]);

  const id = `r${randomBytes(4).toString("hex")}`;
  const rule = { id, ...def, created_at: iso(now), expires_at: expires, enabled: true, paused: false, disabled_reason: null, pending: null };
  commitRules((rules) => [...rules, rule], { status: "added", rule: id, approved_with: flags.approve });
  const upcoming = nextOf(rule, {}, Date.now());
  return out(`Rule ${id} added.\n${lines.join("\n")}\nNext: ${nextText(upcoming)}.\nIt runs only while \`sato-agent auto daemon\` runs, or when \`sato-agent auto run-due\` is called (docs/automation.md).`, { id, rule: shownRule(rule), plain: lines, commands, next: upcoming });
}

async function resume(id) {
  const rule = ruleById(readRules().rules, id);
  if (rule.enabled && !rule.paused) throw new UsageError(`rule ${rule.id} is already on`);
  if (flags["dry-run"]) throw new UsageError("auto resume has no dry run");
  if (spends(rule) && (await import("../policy.js")).loadPolicy({ now: Date.now() })?.approval === "ask") {
    throw new Refused([{ rule: "approval_mode_ask", message: "the owner has this wallet ask before every spend, so a rule that spends could never run by itself. Nothing changed. The owner can allow spends inside the limits with `sato-agent policy set --approval auto`." }]);
  }
  const earlier = firesOnce(rule) ? earlierRun(rule, history()) : null;
  const again = earlier ? [`It was already used (${earlier.how}, ${earlier.at}). Approving lets it spend once more: \`sato-agent history\` shows what the wallet did.`] : [];
  await authorize({ cmd: "auto resume", rule_id: rule.id, rule_sha256: definitionSha(rule) }, ["Lets this rule run again with no further approval:", ...describe(rule).map((l) => `  ${l}`), ...again]);
  // Resuming arms it again: a rule that runs once counts its runs from here.
  commitRules((rules) => rules.map((r) => (r.id === rule.id ? { ...r, enabled: true, paused: false, disabled_reason: null, armed_at: iso(Date.now()) } : r)), { status: "resumed", rule: rule.id, approved_with: flags.approve });
  // What fell due while it was off stays undone.
  saveState(rule.id, { cursor: rule.schedule ? Date.now() : undefined, failures: 0, failed_runs: 0, retry_at: undefined, failure_counted_at: undefined, fired_at: undefined });
  return out(`Rule ${rule.id} is on again.`, { id: rule.id, status: "on" });
}

/** `auto set all`: the same change to every rule it means something for, and how many rules there may be, under one approval. */
async function setAll() {
  const { rules, maxRules } = readRules();
  const now = Date.now();
  const asked = SET_FLAGS.filter((f) => flags[f] !== undefined);
  const most = flags["max-rules"] === undefined ? undefined : maxRulesOf(flags["max-rules"]);
  if (most === undefined && !asked.length) changesOf({}, {}, now); // says what `auto set` takes
  const useless = asked.find((f) => !rules.some((r) => applies(r, f)));
  if (useless) throw new UsageError(rules.length ? `--${useless} does not apply to any of your rules` : "there are no rules yet");
  const plan = new Map();
  for (const rule of rules) {
    const mine = Object.fromEntries(asked.filter((f) => applies(rule, f)).map((f) => [f, flags[f]]));
    if (Object.keys(mine).length) plan.set(rule.id, changesOf(rule, mine, now));
  }
  const typed = Object.fromEntries([...asked, ...(most === undefined ? [] : ["max-rules"])].map((f) => [f, String(flags[f])]));
  const what = Object.entries(typed).map(([k, v]) => `--${k} ${v}`).join(" ");
  const widens = [...plan.values()].some((p) => p.widens) || (most !== undefined && moreThan(maxRules, most));
  const ids = [...plan.keys()];
  if (widens) {
    const shas = Object.fromEntries(rules.filter((r) => plan.has(r.id)).map((r) => [r.id, definitionSha(r)]));
    await authorize({ cmd: "auto set", rule_id: "all", rules: shas, changes: typed }, [`Lets your rules do more, from this approval on: ${what}`, ...(ids.length ? [`  for: ${ids.join(", ")}`] : [])]);
  }
  commitRules((all) => all.map((r) => (plan.has(r.id) ? { ...applyChanges(r, plan.get(r.id).changes, now), pending: null } : r)), { status: widens ? "widened" : "narrowed", rule: "all", rules: ids, changes: typed, ...(widens ? { approved_with: flags.approve } : {}) }, { maxRules: most });
  return out(`In force now${ids.length ? ` for ${ids.length} rule${ids.length === 1 ? "" : "s"}` : ""}: ${what}.`, { id: "all", rules: ids, applied: Object.keys(typed) });
}

async function set(id) {
  if (id === "all") return setAll();
  const rule = ruleById(readRules().rules, id);
  const now = Date.now();
  const { typed, changes, widens } = changesOf(rule, flags, now);
  const what = Object.entries(typed).map(([k, v]) => `--${k} ${v}`).join(" ");
  if (widens) {
    await authorize({ cmd: "auto set", rule_id: rule.id, rule_sha256: definitionSha(rule), changes: typed }, [`Lets rule ${rule.id} do more, from this approval on: ${what}`, ...describe(rule).map((l) => `  now: ${l}`)]);
  }
  // `pending: null` also ends a widening that an older kit left waiting: this newer choice is the owner's last word.
  commitRules((rules) => rules.map((r) => (r.id === rule.id ? { ...applyChanges(r, changes, now), pending: null } : r)), { status: widens ? "widened" : "narrowed", rule: rule.id, changes: typed, ...(widens ? { approved_with: flags.approve } : {}) });
  return out(`In force now: ${what}.`, { id: rule.id, applied: changes.map((c) => c.flag) });
}

function pause(id) {
  const rule = ruleById(readRules().rules, id);
  commitRules((rules) => rules.map((r) => (r.id === rule.id ? { ...r, paused: true } : r)), { status: "paused", rule: rule.id });
  return out(`Rule ${rule.id} is paused. A run already started is not undone.`, { id: rule.id, status: "paused" });
}

function remove(id) {
  if (!id) throw new UsageError("auto remove <id|all>");
  const read = readRules();
  if (id === "all") {
    const ids = read.rules.map((r) => r.id);
    commitRules(() => [], { status: "removed", rule: "all" }, { fromNothing: true });
    dropState();
    return out(`Every rule is removed (${ids.length}). The run log is kept.`, { removed: ids });
  }
  if (read.tampered) throw new PlainError(TAMPERED);
  const rule = ruleById(read.rules, id);
  commitRules((rules) => rules.filter((r) => r.id !== rule.id), { status: "removed", rule: rule.id });
  dropState([rule.id]);
  return out(`Rule ${rule.id} is removed. Its runs stay in the log.`, { removed: [rule.id] });
}

async function runNow() {
  const result = await runDue({ dry: Boolean(flags["dry-run"]) });
  await tellFailures(result.runs ?? []);
  if (result.stopped) throw new Refused(stopRefusals());
  if (result.busy) return out("Another run is in progress; nothing was done here.", { busy: true, runs: [] });
  if (flags["dry-run"]) {
    const text = result.due.map((d) => `${d.rule}  ${d.would}${d.occurrence ? `  ${d.occurrence}` : ""}${d.reason ? `  ${clean(d.reason, 300)}` : ""}${(d.commands ?? []).map((c) => `\n  ${clean(c, 600)}`).join("")}`);
    return out(`DRY RUN: nothing ran.\n${text.join("\n") || "Nothing is due."}`, { dry_run: true, due: result.due });
  }
  return out(result.runs.map(runLine).join("\n") || "Nothing was due.", { runs: result.runs });
}

/** A run that was started and failed goes to the owner's alert channels: the rule stays on, and tries again after a wait. */
async function tellFailures(done) {
  const failed = done.filter((r) => r.finished_at && ["error", "unknown"].includes(r.state));
  if (!failed.length) return;
  const { anyChannel, emit } = await import("../notify/index.js");
  if (!anyChannel()) return;
  for (const r of failed) await emit({ type: "automation_refused", id: `${r.id}:${r.state}`, ts: r.at, data: { rule_id: r.rule, status: r.state, usd: r.usd, next: r.retry_at ? `not tried again before ${r.retry_at}` : undefined } });
}

/** Low balances and the daily summary read the chain, so the daemon asks for them this often, not at every look. */
const CHECK_EVERY_MS = 15 * 60_000;

/** How long the daemon waits between looks: what the owner gave, else a minute, or less when a rule's schedule is faster. */
function lookEvery() {
  if (flags.every !== undefined) return duration(flags.every, "--every");
  const on = readRules().rules.filter((r) => r.enabled && !r.paused && r.schedule);
  return Math.min(LOOK_MS, ...on.map((r) => parseSchedule(r.schedule)).filter((s) => s.kind === "every").map((s) => s.ms));
}

/** What has been recorded goes to the owner's alert channels, if there are any. An alert never stops the automation. */
async function tellOwner(from, checks) {
  try {
    const { anyChannel, flush, gather } = await import("../notify/index.js");
    if (!anyChannel()) return;
    await gather({ from });
    if (checks) {
      const [{ runChecks }, { readConfig }] = await Promise.all([import("../notify/checks.js"), import("../notify/config.js")]);
      await runChecks(readConfig());
    }
    await flush({ budgetMs: 30_000 });
  } catch {
    /* the next look tries again */
  }
}

async function daemon() {
  const startedAt = Date.now();
  let ending = false;
  let wake = () => {};
  const end = () => {
    ending = true;
    wake();
  };
  try {
    clearOwnLeftover("automation-daemon");
    return await withLock(
      async () => {
        process.on("SIGINT", end);
        process.on("SIGTERM", end);
        say(`Automation is running: rules are looked at every ${span(lookEvery())}. Ctrl-C ends it after the run in progress.`);
        let ticks = 0;
        let told = -Infinity;
        let checked = -Infinity;
        let count = 0;
        let problem = null;
        while (!ending) {
          try {
            const result = await runDue();
            count += result.runs.length;
            for (const r of result.runs) if (!r.repeated) say(runLine(r));
            await tellFailures(result.runs);
            const note = result.stopped ? "Nothing runs: the owner's stop is on." : null;
            if (note && note !== problem) say(note);
            problem = note;
          } catch (err) {
            const note = clean(err.message, 400);
            if (note !== problem) say(note);
            problem = note;
          }
          // Alerts can take a while to send, so faster looks do not each wait for them.
          if (ticks === 0 || Date.now() - told >= LOOK_MS - 1_000) {
            const checks = Date.now() - checked >= CHECK_EVERY_MS - 1_000;
            told = Date.now();
            if (checks) checked = told;
            await tellOwner(startedAt, checks);
          }
          ticks++;
          if (flags.once || ending) break;
          // To the next whole minute (or whatever the pace is), so a daily time is met within seconds.
          const pace = lookEvery();
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, pace - (Date.now() % pace) + 50);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        }
        return out("Automation ended.", { ended: true, looks: ticks, runs: count });
      },
      { name: "automation-daemon", waitMs: 100 },
    );
  } catch (err) {
    if (err instanceof LockTimeout && err.lock === "automation-daemon") throw new PlainError("another `auto daemon` is already running for this folder");
    throw err;
  } finally {
    process.off("SIGINT", end);
    process.off("SIGTERM", end);
  }
}

function list() {
  const read = readRules();
  const state = readState().rules;
  const past = history();
  const now = Date.now();
  const rules = read.rules.map((r) => view(r, state[r.id] ?? {}, past, now));
  return out([...warnings(read), ...(rules.length ? rules.map(listLine) : ["No rules. `sato-agent auto add <type>` makes one (docs/automation.md)."])].join("\n"), { rules, tampered: read.tampered, stopped: readStop().stopped });
}

function show(id) {
  const read = readRules();
  const rule = ruleById(read.rules, id);
  const past = history();
  const v = view(rule, readState().rules[rule.id] ?? {}, past, Date.now());
  const recent = past.filter((r) => r.rule === rule.id).slice(-10);
  const lines = [...warnings(read), listLine(v), ...describe(rule).map((l) => `  ${l}`), `  runs counted: ${v.runs_counted}; USD in 24 h: ${v.usd_last_24h}; failures in a row: ${v.failures_in_a_row}`];
  if (rule.pending) lines.push(`  approved earlier, applies at the next run: ${rule.pending.changes.map((c) => `--${c.flag} ${c.value ?? "none"}`).join(" ")}`);
  if (v.caps_maybe_not_yours.length) lines.push(`  ${unsureLine(rule.id, v.caps_maybe_not_yours)}`);
  if (v.last_check?.note) lines.push(`  last check: ${clean(v.last_check.note, 300)}`);
  const noFee = spendsWithoutFee(rule.id, Date.now());
  if (noFee) lines.push(`  ${noFee} swap or bridge in the last 24 hours ${noFee === 1 ? "has" : "have"} no fee on the ledger row, and ${noFee === 1 ? "is" : "are"} counted without it`);
  // What the card only measures is printed in full for the owner at a terminal, never into a tool's answer to an AI (MCP):
  // a link's query can hold an access key. JSON.stringify keeps control characters from reaching the terminal.
  const full = process.env.SATO_AGENT_MCP === "1" ? [] : hiddenParts(rule);
  lines.push(...full.map((h) => `  the ${h.what}, in full: ${JSON.stringify(h.value)}`));
  lines.push(...recent.map((r) => `  ${runLine(r)}`));
  return out(lines.join("\n"), { rule: v, plain: describe(rule), runs: recent, ...(full.length ? { full: Object.fromEntries(full.map((h) => [h.key, h.value])) } : {}), ...(noFee ? { spends_without_fee_recorded: noFee } : {}) });
}

function listRuns(id) {
  const all = history(id ?? null).slice(-50);
  return out(all.map(runLine).join("\n") || "No runs yet.", { runs: all });
}

function upcoming() {
  const read = readRules();
  const state = readState().rules;
  const now = Date.now();
  const rows = read.rules
    .map((r) => ({ id: r.id, name: r.name, next: nextOf(r, state[r.id] ?? {}, now), command: commandText(r) }))
    .filter((r) => r.next)
    .sort((a, b) => String(a.next.at ?? "~").localeCompare(String(b.next.at ?? "~")));
  return out([...warnings(read), ...(rows.length ? rows.map((r) => `${nextText(r.next)}  ${r.id}  ${clean(r.command, 600)}`) : ["Nothing is scheduled."])].join("\n"), { next: rows, tampered: read.tampered, stopped: readStop().stopped });
}

export async function main(command, args) {
  switch (command) {
    case "auto": {
      const [sub = "list", id, ...more] = args;
      if (more.length) throw new UsageError("too many words: `sato-agent help` shows what `auto` takes");
      if (flags.every !== undefined && sub !== "daemon") throw new UsageError("--every is how often the daemon looks: `sato-agent auto daemon --every 10s`. A rule's own times are its --schedule");
      if (flags["max-rules"] !== undefined && !(sub === "set" && id === "all")) throw new UsageError("--max-rules is about all the rules: `sato-agent auto set all --max-rules <n|none>`");
      if (sub === "add") return add(id);
      if (sub === "list") return list();
      if (sub === "show") return show(id);
      if (sub === "next") return upcoming();
      if (sub === "runs") return listRuns(id);
      if (sub === "pause") return pause(id);
      if (sub === "resume") return resume(id);
      if (sub === "set") return set(id);
      if (sub === "remove") return remove(id);
      if (sub === "run-due") return runNow();
      if (sub === "daemon" && !flags["dry-run"]) return daemon();
      throw new UsageError("auto add|list|show|next|runs|pause|resume|set|remove|run-due|daemon");
    }
  }
}
