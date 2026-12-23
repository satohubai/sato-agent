// The authority's two files, in <kit home>/authority/:
//
//   journal.jsonl  the record, append-only: one JSON line per change, chained (`seq`, and `prev` = SHA-256 of the line before).
//   snapshot.json  a cache of the state after line `seq`, replaced whole (temp file, fsync, rename). It can always be rebuilt
//                  from the journal; it also lets a cut journal be seen.
//
// A line counts only when it was written whole, newline included, and fsynced before the call that wrote it returns. So a torn
// last line was never acted on: it is dropped, and cut off before the next line is written. Anything else that does not fit the
// chain stops the authority (AuthorityDamaged): a record that cannot be read in full never gives budget back.
//
// Past a size cap the journal is compacted: the state is written whole to base.json (the record from then on), the snapshot is
// removed, and the journal is replaced by an empty one, in that order. A crash between any two steps reads the same state:
// journal lines the base already holds are recognised by the chain and skipped.
//
// Every function here must be called under withAuthorityLock (./lock.js).

import fs from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { ensureHome, home, writePrivate } from "../store.js";
import { apply, emptyState } from "./state.js";

export const SNAPSHOT_SCHEMA = "sato-agent.authority-snapshot/v1";
const ZERO = "0".repeat(64);

export const journalDir = () => join(home(), "authority");
export const journalFile = () => join(journalDir(), "journal.jsonl");
export const snapshotFile = () => join(journalDir(), "snapshot.json");
export const baseFile = () => join(journalDir(), "base.json");
export const BASE_SCHEMA = "sato-agent.authority-base/v1";
export const COMPACT_BYTES = 1024 * 1024;

export class AuthorityDamaged extends Error {
  constructor(why) {
    super(`the spending authority's record cannot be trusted (${why}), so it allows nothing. Keep ${journalDir()} as it is and tell the owner.`);
    this.name = "AuthorityDamaged";
    this.rule = "authority_damaged";
  }
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function readOrNull(path) {
  try {
    return fs.readFileSync(path);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw new AuthorityDamaged(`${path} cannot be read: ${err.code}`);
  }
}

function snapshotNow() {
  const raw = readOrNull(snapshotFile());
  if (raw === null) return null;
  try {
    const s = JSON.parse(raw.toString("utf8"));
    return s?.schema === SNAPSHOT_SCHEMA && Number.isInteger(s.seq) && Number.isInteger(s.bytes) && s.state && s.digest === sha256(JSON.stringify(s.state)) ? s : null;
  } catch {
    return null; // a damaged cache: the journal is replayed from its start
  }
}

/** The compacted state, or null when the journal was never compacted. Unlike the snapshot it cannot be rebuilt, so damage stops. */
function baseNow() {
  const raw = readOrNull(baseFile());
  if (raw === null) return null;
  let b = null;
  try {
    b = JSON.parse(raw.toString("utf8"));
  } catch {
    /* below */
  }
  if (b?.schema !== BASE_SCHEMA || !Number.isInteger(b.seq) || b.digest !== sha256(JSON.stringify(b.state))) throw new AuthorityDamaged("the compacted record (base.json) was changed");
  return b;
}

/** Where the lines after the base start: 0 for a journal begun after it, past its line `seq` for one a crash left uncompacted. */
function afterBase(buf, base) {
  const first = buf.indexOf(0x0a);
  if (first === -1) return 0;
  let seq;
  try {
    seq = JSON.parse(buf.subarray(0, first).toString("utf8")).seq;
  } catch {
    return 0; // judged by the replay
  }
  if (!Number.isInteger(seq) || seq > base.seq) return 0;
  let at = 0;
  while (at < buf.length) {
    const end = buf.indexOf(0x0a, at);
    if (end === -1) break;
    if (sha256(buf.subarray(at, end)) === base.head) return end + 1;
    at = end + 1;
  }
  throw new AuthorityDamaged("the journal and the compacted record do not meet: lines are missing or changed");
}

/**
 * The state now: `{ state, seq, head, bytes }`, where `bytes` is the length of the journal's whole, good lines (a torn tail
 * stands after it).
 */
export function load() {
  const buf = readOrNull(journalFile()) ?? Buffer.alloc(0);
  const base = baseNow();
  let snap = snapshotNow();
  // A snapshot no newer than the base speaks of the journal as it was before compaction.
  if (base && snap && snap.seq <= base.seq) snap = null;
  let state = base ? base.state : emptyState();
  let seq = base ? base.seq : 0;
  let head = base ? base.head : ZERO;
  let at = base && !snap ? afterBase(buf, base) : 0;
  if (snap) {
    if (buf.length < snap.bytes) throw new AuthorityDamaged("the journal is shorter than it was: lines are missing");
    // The line the snapshot ends on must still be that line.
    const start = buf.lastIndexOf(0x0a, snap.bytes - 2) + 1;
    if (snap.bytes > 0 && (buf[snap.bytes - 1] !== 0x0a || sha256(buf.subarray(start, snap.bytes - 1)) !== snap.head)) throw new AuthorityDamaged("the journal was changed");
    ({ state, seq, head } = snap);
    at = snap.bytes;
  }
  while (at < buf.length) {
    const end = buf.indexOf(0x0a, at);
    if (end === -1) break; // torn: no newline, so the write never finished
    const line = buf.subarray(at, end);
    let e;
    try {
      e = JSON.parse(line.toString("utf8"));
    } catch {
      if (end === buf.length - 1) break; // torn: the last line, not whole
      throw new AuthorityDamaged(`line ${seq + 1} of the journal is not JSON`);
    }
    if (e?.seq !== seq + 1 || e.prev !== head) throw new AuthorityDamaged(`line ${seq + 1} of the journal does not follow the one before it`);
    state = apply(state, e);
    seq = e.seq;
    head = sha256(line);
    at = end + 1;
  }
  return { state, seq, head, bytes: at };
}

/**
 * Append one change to what `load()` returned, make it durable, then refresh the snapshot. Returns what load() would now.
 * A snapshot that cannot be written is not an error: the change is in the journal.
 */
export function append(loaded, event) {
  ensureHome();
  fs.mkdirSync(journalDir(), { recursive: true, mode: 0o700 });
  const full = { seq: loaded.seq + 1, prev: loaded.head, ...event };
  const text = JSON.stringify(full);
  const fd = fs.openSync(journalFile(), "a", 0o600);
  try {
    if (fs.fstatSync(fd).size > loaded.bytes) fs.ftruncateSync(fd, loaded.bytes); // the torn tail
    fs.writeFileSync(fd, `${text}\n`); // the whole line, however many write calls it takes
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  const next = { state: apply(loaded.state, JSON.parse(text)), seq: full.seq, head: sha256(text), bytes: loaded.bytes + Buffer.byteLength(text) + 1 };
  try {
    if (next.bytes > COMPACT_BYTES) return compact(next);
    writePrivate(snapshotFile(), JSON.stringify({ schema: SNAPSHOT_SCHEMA, digest: sha256(JSON.stringify(next.state)), ...next }) + "\n", { atomic: true });
  } catch {
    /* the journal is the record */
  }
  return next;
}

/**
 * Move what `load()` returned into base.json and start an empty journal. Returns what load() would now.
 * @param {object} [options]
 * @param {number} [options.stopAfter]  Tests: stop after step 1, 2 or 3, as a crash there would.
 */
export function compact(loaded, { stopAfter = 3 } = {}) {
  const { state, seq, head } = loaded;
  writePrivate(baseFile(), JSON.stringify({ schema: BASE_SCHEMA, digest: sha256(JSON.stringify(state)), state, seq, head }) + "\n", { atomic: true });
  if (stopAfter < 2) return loaded;
  fs.rmSync(snapshotFile(), { force: true });
  if (stopAfter < 3) return loaded;
  writePrivate(journalFile(), "", { atomic: true });
  return { state, seq, head, bytes: 0 };
}
