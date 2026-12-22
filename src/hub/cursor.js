// The place `changes` got to, in one small file of its own, outside the wallet's folder: { version, cursor, seen }.
// `cursor` is the date Sato Hub said to ask from next; `seen` holds a short key for each change already shown.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

const MAX_SEEN = 5000;
export const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Where the file is, or null when the setting points into the wallet's folder. */
export function stateFile(env = process.env) {
  const file = resolve(env.SATO_AGENT_HUB_STATE || join(homedir(), ".sato-agent-hub", "changes.json"));
  const wallet = resolve(env.SATO_AGENT_HOME || join(homedir(), ".sato-agent"));
  const inside = relative(wallet, file);
  return inside === "" || (!inside.startsWith("..") && !isAbsolute(inside)) ? null : file;
}

/** What is saved. `unreadable`: there is a file and it is not one of ours, so nothing from it is used. */
export function readState(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    return { cursor: null, seen: [], unreadable: err?.code !== "ENOENT" };
  }
  try {
    const s = JSON.parse(text);
    if (s?.version === 1 && DATE.test(s.cursor) && Array.isArray(s.seen)) return { cursor: s.cursor, seen: s.seen.filter((k) => typeof k === "string"), unreadable: false };
  } catch {
    /* below */
  }
  return { cursor: null, seen: [], unreadable: true };
}

/** Written to a file beside it and moved into place, so a run that stops part way leaves the old one. Newest keys are kept. */
export function writeState(file, { cursor, seen }) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.${process.pid}.tmp`;
  writeFileSync(next, `${JSON.stringify({ version: 1, cursor, seen: seen.slice(-MAX_SEEN) })}\n`, { mode: 0o600 });
  renameSync(next, file);
}
