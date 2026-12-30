// What automation keeps, in the agent's folder and apart from wallet.json:
//   automation.json        the rules as the owner approved them. Sealed like policy.json: its digest is in integrity.json
//                          (`automation_sha256`) and every change is a ledger line (kind "automation"). Edited outside the kit,
//                          no rule runs.
//   automation-state.json  where each rule's schedule has been looked at up to, its failures in a row, what it has seen.
//   automation-runs.jsonl  one line per step of a run, appended: `started` before the command, then how it ended.

import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { PlainError } from "../errors.js";
import { commitAutomation, sha256, withLedgerLock } from "../integrity.js";
import { appendLine, home, paths, readJson, readLines, writePrivate } from "../store.js";

export const rulesPath = () => join(home(), "automation.json");
export const statePath = () => join(home(), "automation-state.json");
export const runsPath = () => join(home(), "automation-runs.jsonl");
export const SCHEMA = "sato-agent.automation/v1";

const textOf = (path) => {
  try {
    return fs.readFileSync(path, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
};

/** One look at the rules and the seal. Takes no lock and writes nothing. */
function look() {
  const text = textOf(rulesPath());
  let want = null;
  try {
    want = JSON.parse(textOf(paths.integrity()) ?? "null")?.automation_sha256 ?? null;
  } catch {
    want = undefined;
  }
  return { text, ok: want !== undefined && (text === null ? null : sha256(text)) === want };
}

export const TAMPERED = "The automation rules (automation.json) do not match what the kit last wrote there, so no rule runs. Tell the owner. Only the owner can ask for `sato-agent auto remove all`, which removes every rule; then add them again.";

/**
 * The rules: `{ rules, tampered, maxRules }` (`maxRules`: how many the owner allows, null for any number). When the file does not match its seal, the rules are still listed (to be looked at) and
 * `tampered` is true: nothing may run them or write them back.
 */
export function readRules() {
  let seen = look();
  // A change being written right now looks the same for a moment.
  if (!seen.ok) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
    seen = look();
  }
  let rules = [];
  let maxRules = null;
  if (seen.text !== null) {
    try {
      const v = JSON.parse(seen.text);
      if (!Array.isArray(v?.rules)) throw new Error();
      rules = v.rules;
      maxRules = v.max_rules ?? null;
    } catch {
      return { rules: [], tampered: true, maxRules };
    }
  }
  return { rules, tampered: !seen.ok, maxRules };
}

/**
 * Change the rules in one step under the ledger lock: read, `change(rules)` gives the new list, write, seal and record `row`.
 * A file that does not match its seal is never written back, except emptied (`fromNothing`). `maxRules` replaces how many rules
 * the owner allows; left out, it stays as it is.
 */
export function commitRules(change, row, { fromNothing = false, now = Date.now(), maxRules } = {}) {
  return withLedgerLock(() => {
    const { rules, tampered, maxRules: was } = readRules();
    if (tampered && !fromNothing) throw new PlainError(TAMPERED);
    const next = change(fromNothing ? [] : rules);
    const most = maxRules === undefined ? (tampered ? null : was) : maxRules;
    const text = JSON.stringify({ schema: SCHEMA, ...(most === null ? {} : { max_rules: most }), rules: next }, null, 2) + "\n";
    commitAutomation(text, { id: randomUUID(), ts: new Date(now).toISOString(), kind: "automation", ...row });
    return next;
  });
}

/** The same without a lock, so a read command writes nothing. */
export const readState = () => readJson(statePath()) ?? { rules: {} };

export function saveState(ruleId, patch) {
  return withLedgerLock(() => {
    const state = readState();
    state.rules[ruleId] = { ...state.rules[ruleId], ...patch };
    writePrivate(statePath(), JSON.stringify(state, null, 2) + "\n", { atomic: true });
    return state.rules[ruleId];
  });
}

export function dropState(ids) {
  return withLedgerLock(() => {
    const state = readState();
    for (const id of ids ?? Object.keys(state.rules)) delete state.rules[id];
    writePrivate(statePath(), JSON.stringify(state, null, 2) + "\n", { atomic: true });
  });
}

export function logRun(line) {
  // A line cut off by a crash must not swallow the one written after it.
  const text = textOf(runsPath());
  if (text && !text.endsWith("\n")) fs.appendFileSync(runsPath(), "\n");
  appendLine(runsPath(), line);
}

/** Every readable line of the run log, oldest first. A line cut off by a crash is left out. */
export const runLines = () => readLines(runsPath()).rows;

/**
 * The runs, one per occurrence id, oldest first: the last line of each says how it stands. `running` lists the ids that may be in
 * progress now; any other `started` with no end is `unknown`: what it did is not known, and it is never run again.
 */
export function runs(lines = runLines(), { running = null } = {}) {
  const by = new Map();
  for (const l of lines) by.set(l.id, { ...by.get(l.id), ...l });
  return [...by.values()].map((r) => (r.state === "started" && !running?.has(r.id) ? { ...r, state: "unknown", message: "The run was interrupted before its end was recorded. It is not repeated. `sato-agent history` shows what the wallet did." } : r));
}

/**
 * A lock left by a process that had this process's own number: usual after a container restarts, where the new process gets
 * the old one's pid and would otherwise wait for itself. Only called before this process takes the lock.
 */
export function clearOwnLeftover(name) {
  try {
    if (Number(fs.readFileSync(paths.lock(name), "utf8").split(" ")[0]) === process.pid) fs.unlinkSync(paths.lock(name));
  } catch {
    /* no lock */
  }
}
