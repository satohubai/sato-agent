// The local stop: `sato-agent stop` ends every new spend from this folder at once, until the owner runs `sato-agent resume`.
//
// It is kept in two places, and either one is a stop:
//   stop.json     in the agent's folder. Being there is the stop, whatever it holds: a file, a folder or a link with that name counts,
//                 and so does any error on the way to it. `@satohub/kit` keeps its own stop the same way.
//   ledger.jsonl  a line `kind: "stop"`, chained and sealed like every other line, so deleting stop.json does not end the stop. It is
//                 written when the ledger can be written; `stop` says so when it could not.
// Only `resume` ends it, with the owner's approval: it writes a line `status: "resumed"` and then removes the file.
//
// Read from the disk each time, never from memory: at the start of a command that can sign, before each signature (assertNotStopped)
// and between signing and sending (assertNotStoppedBeforeSending). test/stop-sites.test.js fails when a place that signs or sends has
// no such line in front of it.
//
// A kit version from before the stop reads neither the file nor the line: a process on one keeps running.

import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { Pending, PlainError, Refused } from "./errors.js";
import { appendRow, lastLedgerRepair, ledgerLines, peekIntegrity, withLedgerLock } from "./integrity.js";
import { practiceFlag } from "./practice/suggest.js";
import { home, paths, withLockSync, writePrivate } from "./store.js";

export const STOP_SCHEMA = "sato.kit-stop/v1";
export const STOP_RULE = "kit_stopped";
const MAX_BYTES = 4096;
/** `stop` waits this long for the ledger, no longer: the file is written first and is a stop by itself. */
const LEDGER_WAIT_MS = 2_000;

const isoOrNull = (v) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);
const newId = () => randomBytes(4).toString("hex");

/** stop.json: `there`, `absent`, or `unseen` when the way to it cannot be read. Only a small ordinary file is ever opened. */
function fileState() {
  let s;
  try {
    s = fs.lstatSync(paths.stop());
  } catch (err) {
    return err.code === "ENOENT" ? { file: "absent" } : { file: "unseen" };
  }
  const state = { file: "there", folder: s.isDirectory(), id: `file-${createHash("sha256").update(`${s.ino}:${s.mtimeMs}:${s.size}`).digest("hex").slice(0, 8)}`, since: null };
  if (!s.isFile() || s.size > MAX_BYTES) return state;
  try {
    const d = JSON.parse(fs.readFileSync(paths.stop(), "utf8"));
    if (typeof d?.id === "string" && /^[0-9a-f]{8}$/.test(d.id)) state.id = d.id;
    state.since = isoOrNull(d?.stopped_at);
  } catch {
    /* it is there, and that is the stop */
  }
  return state;
}

/**
 * The ledger's stop lines. A `resumed` line from before the latest repair of a broken ledger does not count (such a ledger cannot show
 * who wrote it, src/integrity.js), a `stopped` line always does.
 */
function ledgerState() {
  let rows;
  try {
    rows = ledgerLines().rows;
  } catch {
    return { ledger: "unreadable", lines: null, row: null };
  }
  const repaired = lastLedgerRepair(rows);
  let row = null;
  let lines = 0;
  rows.forEach((r, i) => {
    if (r?.kind !== "stop") return;
    lines += 1;
    if (r.status !== "resumed") row = r;
    else if (i > repaired) row = null;
  });
  return { ledger: row ? "stopped" : "not", lines, row };
}

/**
 * Is this folder stopped? Reads the disk, writes nothing.
 *   stopped  true for either record, and when one of them cannot be looked at
 *   since    when it was stopped, or null when neither record says
 *   file     there | absent | unseen          ledger  stopped | not | unreadable
 *   key      names this stop: another `stop` changes it, so an approval to end one stop never ends another
 *   lines    how many stop lines the ledger has, null when it cannot be read
 */
export function readStop() {
  const f = fileState();
  const l = ledgerState();
  const since = [f.since, l.row ? isoOrNull(l.row.since ?? l.row.ts) : null].filter(Boolean).sort()[0] ?? null;
  const ids = [f.id, l.row && typeof l.row.id === "string" ? l.row.id : null].filter(Boolean);
  return { stopped: f.file !== "absent" || l.ledger !== "not", since, file: f.file, folder: Boolean(f.folder), ledger: l.ledger, lines: l.lines, key: [...new Set(ids)].join("+") || null };
}

/** The stop as `status`, `doctor` and the MCP server's kit_status show it: null when there is none. */
export function stopShown(s = readStop()) {
  if (!s.stopped) return null;
  const recorded_in = [s.file === "there" ? "stop.json" : null, s.ledger === "stopped" ? "ledger.jsonl" : null].filter(Boolean);
  return { since: s.since, reason: recorded_in.length ? "owner" : "unreadable", recorded_in };
}

const sinceText = (s) => (s.since ? ` since ${s.since}` : "");

/** What `stopShown` returned, as the line `status`, `doctor`, `repair`, `restore` and `unpause` print. */
export const stopLine = (shown) =>
  shown.reason === "owner"
    ? `the owner's stop is on${sinceText(shown)}: this kit signs and sends nothing new from this folder. Only \`resume${practiceFlag()}\` ends it, with the owner's approval; \`repair\` and \`restore\` do not.`
    : "the kit cannot read whether this folder was stopped, so it counts as stopped and nothing new is signed. Tell the owner.";

/** One sentence on why it counts as stopped. */
export function stopWords(s) {
  if (s.file === "there" || s.ledger === "stopped") return `the kit is stopped in this folder${sinceText(s)}`;
  return s.file === "unseen"
    ? "the kit cannot look for its stop file (stop.json) in this agent's folder, so it counts as stopped"
    : "the kit cannot read its ledger to see whether it was stopped, so it counts as stopped";
}

/** About this step only: an earlier step of the same command may have gone out (an approval before a swap), and the caller says so. */
const NOT_SIGNED = "This step was not signed or sent.";

/** How many stop lines the ledger had when this command started; undefined until `startUnderStop` ran. */
let linesAtStart;

/**
 * The refusal while stopped, [] when not. A command that was already running when the kit was stopped does not go on after `resume`
 * either: what it was about to sign was planned before the stop.
 */
export function stopRefusals() {
  const s = readStop();
  if (s.stopped) return [{ rule: STOP_RULE, limit: null, observed: s.since, message: `${stopWords(s)}. Only the owner ends it (\`sato-agent resume\`). ${NOT_SIGNED}` }];
  if (linesAtStart !== undefined && s.lines !== linesAtStart) return [{ rule: STOP_RULE, limit: null, observed: null, message: "the kit was stopped while this command was running, and the owner has resumed it since. This run ends here. " + NOT_SIGNED }];
  return [];
}

/** What the refusal at the start of one command adds: something goes on outside this folder while that command is refused. */
const GOES_ON = {
  "passport keep": "A wallet removal already waiting on the passport keeps running out while the kit is stopped. To cancel it with `passport keep`, the owner has to end the stop first; a linked owner can also cancel it on satohub.ai.",
};

/**
 * The first look, when a command that can sign starts: the refusals, and from here on a stop that was made and ended counts too.
 * `command`: its name in src/commands.js.
 */
export function startUnderStop(command = "") {
  const refusals = stopRefusals();
  linesAtStart = readStop().lines ?? undefined;
  const more = GOES_ON[command];
  return more ? refusals.map((r) => ({ ...r, message: `${r.message} ${more}` })) : refusals;
}

/** For tests in one process: forget when this command started. */
export const forgetStart = () => {
  linesAtStart = undefined;
};

/** The last line before a signature. Throws Refused: nothing was signed by this step, and the caller releases what it reserved. */
export function assertNotStopped() {
  const refusals = stopRefusals();
  if (refusals.length) throw new Refused(refusals);
}

/**
 * Between a signature and sending it. Throws Pending with `sent: false`: a signature exists, so the spend stays counted, as with every
 * result the kit does not know. `what`: what was signed, as the start of a sentence. `details`: the tx, its explorer link, `counted`.
 */
export function assertNotStoppedBeforeSending(what, details = {}) {
  if (!stopRefusals().length) return;
  throw new Pending(`${what} was signed, and the kit was stopped before it was sent. It was not sent.`, { ...details, sent: false, stopped: true });
}

function syncFolder() {
  try {
    const fd = fs.openSync(home(), "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* not every file system can; the read-back below is what counts */
  }
}

/**
 * The ledger line for `stop`, when the ledger takes one. A folder from before v0.6 is left as it is: a line would seal it. One lock
 * around all of it, with the short wait: `peekIntegrity` and `appendRow` take the same lock, which inside it just runs (src/store.js).
 */
function writeLine(row) {
  try {
    return withLockSync(
      () => {
        if (peekIntegrity().adoptable) return false;
        appendRow(row);
        return true;
      },
      { name: "ledger", waitMs: LEDGER_WAIT_MS },
    );
  } catch {
    return false;
  }
}

/**
 * Stop this folder: the file first, then the ledger line, then read both back. No network, no approval, no policy. `recorded` is true
 * only when one of the two was read back. A stop on top of a stop keeps the time of the earlier one and gets a new key.
 */
export function setStop(now = Date.now()) {
  const before = readStop();
  const at = new Date(now).toISOString();
  const row = { ts: at, id: newId(), kind: "stop", status: "stopped", since: (before.stopped && before.since) || at };
  let failed = null;
  const put = () => {
    try {
      writePrivate(paths.stop(), JSON.stringify({ schema: STOP_SCHEMA, stopped_at: row.since, id: row.id }) + "\n", { atomic: true });
      syncFolder();
      failed = null;
    } catch (err) {
      failed = err;
    }
  };
  put();
  writeLine(row);
  let state = readStop();
  if (state.file === "absent" && !failed) {
    put(); // a `resume` running at the same moment took it away
    state = readStop();
  }
  return { recorded: state.file === "there" || state.ledger === "stopped", already: before.stopped && before.file !== "unseen", state, error: failed?.code ?? null };
}

const notEnded = (message) => Object.assign(new PlainError(`${message} The kit is still stopped.`), { code: "stop_not_ended" });

/** approvals.json is damaged: `resume` cannot end the approvals from before the stop, so it does not end the stop. `path`: the file. */
export const approvalsDamaged = (path) =>
  notEnded(`${path} cannot be read as the kit wrote it, so \`resume\` cannot end the approval codes in it. No command of this kit repairs that file. The owner (not the agent) has to move it out of this folder, then run \`resume\` again. It holds only approval codes, and none of them works once it is gone.`);

/** Why `resume` cannot end this stop, thrown before a code is handed out; nothing when it can. */
export function assertStopCanEnd(s = readStop()) {
  if (s.file === "unseen") throw notEnded(`${paths.stop()} cannot be looked at, so \`resume\` cannot tell what is there. The owner has to make this folder readable first.`);
  if (s.folder) throw notEnded(`${paths.stop()} is a folder, and \`resume\` removes only a file or a link. The owner has to move that folder away, then run \`resume\` again.`);
  if (s.ledger === "unreadable") throw notEnded("The ledger (ledger.jsonl) cannot be read, so `resume` cannot tell whether it holds a stop, nor record the end of one. The owner has to make it readable first.");
}

/**
 * End the stop named by `key`, with the owner's approval code. `forget` makes every code given before now unusable (src/approvals.js).
 * The line comes before the file is removed, so a crash in between leaves the folder stopped. Another `stop` in the meantime changes
 * the key, or adds its own line after this one; either way the folder stays stopped.
 */
export function endStop(key, { code, forget, now = Date.now() }) {
  return withLockSync(
    () =>
      withLedgerLock(() => {
        const s = readStop();
        assertStopCanEnd(s);
        if (s.key !== key) throw notEnded("The kit was stopped again after this approval was asked for, so the approval does not fit any more. The owner can run `resume` again.");
        forget();
        const at = new Date(now).toISOString();
        appendRow({ ts: at, id: key, kind: "stop", status: "resumed", since: s.since, approved_with: code });
        try {
          fs.unlinkSync(paths.stop());
        } catch (err) {
          if (err.code !== "ENOENT") throw notEnded(`${paths.stop()} could not be removed (${err.code ?? "error"}).`);
        }
        syncFolder();
        if (readStop().stopped) throw notEnded("After the stop was taken away, it was still there when the kit looked again.");
        return { ended_at: at, since: s.since };
      }),
    { name: "approvals" },
  );
}
