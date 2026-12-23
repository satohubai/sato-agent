// The shadow log: <kit home>/authority-shadow.jsonl, one line per comparison of the ledger's answer and the authority's. It is
// a diagnostic, not a record of money, so it is cut to the newest lines when it passes its size cap.

import fs from "node:fs";
import { join } from "node:path";
import { ensureHome, home, writePrivate } from "../store.js";

export const SHADOW_CAP_BYTES = 1024 * 1024;
export const shadowFile = () => join(home(), "authority-shadow.jsonl");

/** Keep the newest whole lines that fit in half the cap. Returns how many lines were dropped. */
export function trimShadow(cap = SHADOW_CAP_BYTES) {
  let text;
  try {
    if (fs.statSync(shadowFile()).size <= cap) return 0;
    text = fs.readFileSync(shadowFile(), "utf8");
  } catch {
    return 0;
  }
  const lines = text.split("\n").filter(Boolean);
  const kept = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    bytes += Buffer.byteLength(lines[i]) + 1;
    if (bytes > cap / 2) break;
    kept.unshift(lines[i]);
  }
  writePrivate(shadowFile(), kept.map((l) => `${l}\n`).join(""), { atomic: true });
  return lines.length - kept.length;
}

/** Append one line. Never throws: a diagnostic must not change what a spend does. */
export function appendShadow(line) {
  try {
    ensureHome();
    fs.appendFileSync(shadowFile(), `${JSON.stringify(line)}\n`, { mode: 0o600 });
    trimShadow();
    return line;
  } catch {
    return null;
  }
}

/** Counts by command (`point`) and by the rules of the lines where the two disagreed. */
export function shadowReport() {
  let text = "";
  try {
    text = fs.readFileSync(shadowFile(), "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  const report = { lines: 0, unreadable: 0, agree: 0, disagree: 0, not_compared: 0, by_command: {}, disagreements_by_rule: {} };
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let l;
    try {
      l = JSON.parse(raw);
    } catch {
      report.unreadable += 1;
      continue;
    }
    report.lines += 1;
    const bucket = l.agree === true ? "agree" : l.agree === false ? "disagree" : "not_compared";
    report[bucket] += 1;
    const point = String(l.point ?? "unknown");
    report.by_command[point] ??= { agree: 0, disagree: 0, not_compared: 0 };
    report.by_command[point][bucket] += 1;
    if (bucket !== "disagree") continue;
    for (const [side, rules] of [["ledger_only", l.old_rules], ["authority_only", l.new_rules]]) {
      for (const rule of rules ?? []) {
        report.disagreements_by_rule[rule] ??= { ledger_only: 0, authority_only: 0 };
        report.disagreements_by_rule[rule][side] += 1;
      }
    }
  }
  return report;
}
