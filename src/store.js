// Where the agent keeps its state: one private folder on the machine it runs on.
//
//   wallet.json   the agent's own keys (0600). Never printed, never sent anywhere.
//   policy.json   the spending limits. There are no defaults: until they are set,
//                 every command that spends refuses.
//   ledger.jsonl  one line per spend and per limit change. Spend over the last
//                 24 hours is read from it, so a restart does not reset the limit.
//                 Each line carries the SHA-256 of the line before it (src/integrity.js).
//   integrity.json the seal: the wallet's addresses, the SHA-256 of policy.json and
//                 the ledger's last line. Anything that does not match stops spending.
//                 With perps set up it also holds the SHA-256 of perps.json.
//   perps.json    only after `perps enable` (opt-in): the Hyperliquid trading key (0600),
//                 the owner's jurisdiction confirmation and the builder-fee approval.
//                 A hand edit stops perps (perps_tampered) until `perps revoke`.
//   stop.json     only after `stop`: being there is the stop (src/stop.js). The ledger
//                 holds a line about it too. `resume` ends it, with the owner's approval.
//   x402-unfinished/ one file (0600) per signed x402 payment whose answer has not arrived:
//                 the signed payment itself, so that the answer can be asked for again
//                 without a second one. Deleted when it has no use (src/x402-unfinished.js).
//   spend.lock    held while a spend is checked and reserved, so two commands
//                 running at once cannot both fit under the same limit.
//
// SATO_AGENT_HOME moves the folder (tests use a temp dir; two bots on one
// computer each use their own).

import fs from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DamagedFile } from "./errors.js";

/**
 * The folder in use. Practice mode (docs/practice.md) keeps everything in its own folder, `practice/` inside the kit's: with
 * `--practice` or SATO_AGENT_PRACTICE=1 that folder is used, and SATO_AGENT_HOME may also point straight at it.
 */
export function home() {
  const base = process.env.SATO_AGENT_HOME || join(homedir(), ".sato-agent");
  return process.env.SATO_AGENT_PRACTICE === "1" && !fs.existsSync(join(base, PRACTICE_MARKER)) ? join(base, "practice") : base;
}

/** The file that makes a folder a practice folder. */
export const PRACTICE_MARKER = "practice.json";

/** Is the folder in use a practice folder? Its network is then simulated, whatever the command line says. */
export function isPractice() {
  return process.env.SATO_AGENT_PRACTICE === "1" || fs.existsSync(join(home(), PRACTICE_MARKER));
}

export const paths = {
  wallet: () => join(home(), "wallet.json"),
  policy: () => join(home(), "policy.json"),
  ledger: () => join(home(), "ledger.jsonl"),
  integrity: () => join(home(), "integrity.json"),
  // Perps (Hyperliquid, opt-in): the trading key, the owner's jurisdiction confirmation and the builder-fee approval (0600, sealed).
  perps: () => join(home(), "perps.json"),
  // The local stop (src/stop.js).
  stop: () => join(home(), "stop.json"),
  // The extensions the owner added (src/extend/, 0600, sealed).
  extensions: () => join(home(), "extensions.json"),
  // Which wallet signs and the address the owner approved for it (src/wallet-choice.js, sealed).
  signers: () => join(home(), "signers.json"),
  lock: (name = "spend") => join(home(), `${name}.lock`),
};

export function ensureHome() {
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  fs.chmodSync(home(), 0o700);
}

/**
 * Write a file only its owner can read. `exclusive` refuses to replace an
 * existing file. `atomic` writes a temp file and renames it over the target, so
 * a crash mid-write never leaves half a policy behind.
 */
export function writePrivate(path, text, { exclusive = false, atomic = false } = {}) {
  ensureHome();
  if (atomic && !exclusive) {
    const tmp = `${path}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeSync(fd, text);
      fs.fsyncSync(fd); // on disk before it replaces the old file
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, path);
    return;
  }
  fs.writeFileSync(path, text, { mode: 0o600, flag: exclusive ? "wx" : "w" });
  fs.chmodSync(path, 0o600);
}

/** What the owner can do about a damaged file, where the kit has a way: only what its commands really do. */
const DAMAGED_ADVICE = {
  "wallet.json": "It may hold the only copy of this wallet's private keys. Tell the owner. If the owner saved the backup, `sato-agent restore` under a new NAME (a new launcher and folder) brings the same wallet back; this folder never takes another wallet file while this one is here.",
  "policy.json": "Tell the owner. Only the owner can ask for `sato-agent repair`, which keeps a copy of this file and puts back the limits from the last recorded change.",
};

/**
 * Parse one of the kit's private files. The parser's own message quotes the text around the place it stopped (in wallet.json that
 * can be part of a key), so it is dropped here, with no `cause`: the error names the file and nothing that is in it.
 */
export function parsePrivate(text, path) {
  try {
    return JSON.parse(text);
  } catch {
    // Thrown below, outside the catch: nothing links it to the parser's error.
  }
  throw new DamagedFile(path, `${path} could not be read as JSON, so it may be damaged. Keep the file exactly as it is: do not edit, replace or remove it. ${DAMAGED_ADVICE[basename(path)] ?? "Tell the owner: no command of this kit repairs this file."}`);
}

/** The file as JSON, or null when there is none. A file that is there but damaged throws: it is never read as missing. */
export function readJson(path) {
  return fs.existsSync(path) ? parsePrivate(fs.readFileSync(path, "utf8"), path) : null;
}

export function appendLine(path, obj) {
  ensureHome();
  fs.appendFileSync(path, JSON.stringify(obj, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n", { mode: 0o600 });
}

/** Parsed lines, plus the 1-based numbers of any line that would not parse. */
export function readLines(path) {
  if (!fs.existsSync(path)) return { rows: [], bad: [] };
  const rows = [];
  const bad = [];
  fs.readFileSync(path, "utf8")
    .split("\n")
    .forEach((l, i) => {
      if (!l.trim()) return;
      try {
        rows.push(JSON.parse(l));
      } catch {
        bad.push(i + 1);
      }
    });
  return { rows, bad };
}

const STALE_LOCK_MS = 120_000;

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};

/**
 * Remove a lock only if it is stale (old AND its process is gone), without ever
 * removing a fresh lock another process just took: rename it aside atomically,
 * and if what we moved is not what we judged stale, put it back.
 */
function clearStale(lock, staleMs = STALE_LOCK_MS) {
  let content;
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs <= staleMs) return;
    content = fs.readFileSync(lock, "utf8");
  } catch {
    return;
  }
  if (alive(Number(content.split(" ")[0]))) return;
  const aside = `${lock}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  try {
    fs.renameSync(lock, aside);
  } catch {
    return; // someone else got there first
  }
  try {
    if (fs.readFileSync(aside, "utf8") !== content) fs.linkSync(aside, lock); // not the stale one: restore it
  } catch {
    /* a new lock already exists; leave it */
  }
  fs.rmSync(aside, { force: true });
}

/** Run `fn` holding a named lock (a file created exclusively). Waits up to 30 s. */
/** withLock gave up waiting: another command held the lock for all of `waitMs`. Nothing inside `fn` ran. */
export class LockTimeout extends Error {
  constructor(message, name) {
    super(message);
    this.lock = name;
  }
}

export async function withLock(fn, { name = "spend", waitMs = 30_000 } = {}) {
  ensureHome();
  const lock = paths.lock(name);
  const start = Date.now();
  for (;;) {
    try {
      fs.writeFileSync(lock, `${process.pid} ${new Date().toISOString()}\n`, { flag: "wx", mode: 0o600 });
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      clearStale(lock);
      if (Date.now() - start > waitMs) throw new LockTimeout(`another ${name} is in progress (lock ${lock}); try again`, name);
      await new Promise((r) => setTimeout(r, 50 + Math.random() * 100));
    }
  }
  held.add(name);
  try {
    return await fn();
  } finally {
    held.delete(name);
    try {
      fs.unlinkSync(lock);
    } catch {
      /* already gone */
    }
  }
}

// Locks this process holds through withLock now.
const held = new Set();
/** Does this process hold the lock `name` (taken with withLock)? */
export const holdsLock = (name) => held.has(name);

// Locks this process holds through withLockSync: taking one again from inside it just runs (the work in it is synchronous).
const heldSync = new Set();
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * withLock for synchronous work that lasts milliseconds (the ledger and its seal). A lock left by a process that is gone is
 * cleared after `staleMs`, not two minutes: nothing holds this one for longer than a write.
 */
export function withLockSync(fn, { name, waitMs = 30_000, staleMs = 5_000 } = {}) {
  if (heldSync.has(name)) return fn();
  ensureHome();
  const lock = paths.lock(name);
  const start = Date.now();
  for (;;) {
    try {
      fs.writeFileSync(lock, `${process.pid} ${new Date().toISOString()}\n`, { flag: "wx", mode: 0o600 });
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      clearStale(lock, staleMs);
      if (Date.now() - start > waitMs) throw new Error(`another ${name} write is in progress (lock ${lock}); try again`);
      pause(10 + Math.random() * 20);
    }
  }
  heldSync.add(name);
  try {
    return fn();
  } finally {
    heldSync.delete(name);
    try {
      fs.unlinkSync(lock);
    } catch {
      /* already gone */
    }
  }
}
