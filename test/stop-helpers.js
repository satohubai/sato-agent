// The stop, tried at every moment of a spend. Not a test file: the tests of each kind of spend call it with their own fake network.
//
// The kit looks for stop.json through the default `fs` object each time (src/stop.js). `sweep` counts those looks and stops the folder
// just before the n-th one, for n = 1, 2, 3 ... until a run finishes before the stop comes. What each run did is one short text:
//
//   "refused 0/0"   refused, nothing signed, nothing sent
//   "pending 1/0"   signed once, not sent: unknown to the caller, still counted
//   "refused 1/1"   an earlier step was signed and sent, the next one was not signed
//   "ok 2/2"        the run was over before the stop: the last entry
//
// A test names the whole list. Take one guard away and an entry changes: a "refused 0/0" turns into a "pending 1/0", or a "pending
// 1/0" into something sent.

import assert from "node:assert/strict";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { NOTHING_HAPPENED } from "./helpers.js";
import { Pending, Refused, textOf } from "../src/errors.js";
import { entries, spentLast24h } from "../src/ledger.js";
import { endStop, forgetStart, readStop, setStop, startUnderStop } from "../src/stop.js";
import { paths } from "../src/store.js";

/** End the stop without the owner's step (that one is tested in test/stop.test.js). */
export function unstop() {
  const s = readStop();
  if (s.stopped) endStop(s.key, { code: "test", forget: () => {} });
  forgetStart();
}

/** For the rest of test `t`, work in a copy of the folder: the other tests in that file count what is in theirs. */
export function inACopy(t) {
  const home = process.env.SATO_AGENT_HOME;
  const copy = join(dirname(home), "stopped");
  fs.cpSync(home, copy, { recursive: true });
  process.env.SATO_AGENT_HOME = copy;
  t.after(() => void (process.env.SATO_AGENT_HOME = home));
}

/** Run `fn` and stop the folder just before the kit's n-th look for a stop. Returns { result, err, looks, stopped }. */
export async function stopAtLook(n, fn, { onStop = () => {}, then = setStop } = {}) {
  const real = fs.lstatSync;
  let looks = 0;
  let inside = false;
  let stopped = false;
  fs.lstatSync = function (path, ...rest) {
    if (!inside && String(path) === paths.stop() && ++looks === n) {
      inside = true;
      try {
        onStop();
        then();
        stopped = true;
      } finally {
        inside = false;
      }
    }
    return real.call(this, path, ...rest);
  };
  try {
    return { result: await fn(), err: null, looks, stopped };
  } catch (err) {
    return { result: null, err, looks, stopped };
  } finally {
    fs.lstatSync = real;
  }
}

/**
 * `world()` makes one fresh attempt: { run, signed, sent }, the last two being how many signatures were made and how many of them left
 * the kit so far. `usd`: what one attempt counts. Returns { list, runs }, and checks what holds for every kind of spend.
 */
export async function sweep(world, { usd, max = 40 } = {}) {
  const runs = [];
  for (let n = 1; n <= max; n++) {
    unstop();
    const w = await world();
    const before = spentLast24h().usd;
    const rowsBefore = entries().length;
    const byLedger = !w.signed;
    w.signed ??= () => entries().slice(rowsBefore).filter((r) => r.status === "signed" || r.status === "signed_not_sent").length; // no signer to count at: the ledger's own lines
    let at = null;
    const r = await stopAtLook(n, w.run, { onStop: () => (at = { signed: w.signed(), sent: w.sent() }) });
    const kind = !r.err ? "ok" : r.err instanceof Refused ? "refused" : r.err instanceof Pending ? "pending" : "error";
    const counted = Math.round((spentLast24h().usd - before) * 1e6) / 1e6;
    const run = { text: `${kind} ${w.signed()}/${w.sent()}`, n, err: r.err, result: r.result, counted, rows: entries().slice(rowsBefore), w };
    runs.push(run);
    if (!r.stopped) {
      assert.equal(kind, "ok", `with no stop it runs to the end: ${r.err?.stack}`);
      unstop();
      return { list: runs.map((x) => x.text), runs };
    }
    const why = `stopped at look ${n}: ${run.text} ${r.err?.message ?? ""}`;
    // (The line about a signature can be written just after the stop, so the ledger's count is not compared.)
    assert.deepEqual([byLedger ? 0 : w.signed(), w.sent()], [byLedger ? 0 : at.signed, at.sent], `nothing is signed or sent after the stop; ${why}`);
    if (kind === "refused") assert.ok(r.err.refusals.some((x) => x.rule === "kit_stopped"), why);
    if (kind === "refused" && !w.signed()) assert.equal(counted, 0, `what was reserved is released; ${why}`);
    if (kind === "refused" && w.sent()) {
      // An earlier step went out: what is printed never says that nothing was signed or sent.
      const printed = textOf(r.err, r.err.message, { command: { kind: "spend", verify: ["history"] } });
      assert.doesNotMatch(printed, NOTHING_HAPPENED, `${why}; printed: ${printed}`);
    }
    if (kind === "pending") assert.match(r.err.message, /was not sent/, why);
    if (kind === "pending" && usd !== undefined) assert.equal(counted, usd, `a signature exists, so it stays counted; ${why}`);
  }
  assert.fail(`still looking for a stop after ${max} looks`);
}

/** An attempt that was ready to run (previewed) when the stop came, then a new one after the owner ended the stop. */
export async function stoppedThenResumed(world) {
  unstop();
  const first = await world();
  setStop();
  const before = spentLast24h().usd;
  await assert.rejects(first.run, (e) => e instanceof Refused && e.refusals.some((x) => x.rule === "kit_stopped"));
  assert.deepEqual([first.signed?.() ?? 0, first.sent(), spentLast24h().usd], [0, 0, before]);
  unstop();
  const second = await world();
  startUnderStop();
  const out = await second.run();
  assert.ok(second.sent() > 0, "after resume it runs");
  forgetStart();
  return out;
}

/**
 * The line first, then the bytes: every step of a spend is in the ledger as `signed` (or `approval_signed`) before anything of it leaves
 * this computer, and when that line cannot be written nothing of it leaves. `at`: how much was already sent when each of those lines is
 * written, for one whole run; one line for each step. Then the disk refuses the first of these lines, in a new run the second, and so on.
 * `reset`: a swap or a bridge order that stops there still sends one thing, its approval set back to 0, with a line of its own first.
 */
export async function signedFirst(world, at = [0], { reset = false } = {}) {
  const append = fs.appendFileSync;
  const isSigned = (path, data) => String(path) === paths.ledger() && /"(status|allowance)":"(signed|approval_signed|reset_signed)"/.test(String(data));
  const attempt = async (refuse) => {
    unstop();
    const w = await world();
    const seen = [];
    fs.appendFileSync = function (path, data, ...rest) {
      if (isSigned(path, data) && seen.push(w.sent()) === refuse) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      return append.call(this, path, data, ...rest);
    };
    try {
      const err = await w.run().then(() => null, (e) => e);
      return { err, seen, sent: w.sent() };
    } finally {
      fs.appendFileSync = append;
    }
  };
  const whole = await attempt(0);
  assert.equal(whole.err, null, whole.err?.stack);
  assert.deepEqual(whole.seen, at, "each line is written before its own step is sent");
  assert.equal(whole.sent, at.at(-1) + 1, "and the last step is sent after its line");
  for (let n = 1; n <= at.length; n++) {
    const r = await attempt(n);
    assert.ok(r.err, `line ${n} could not be written: the run ends with an error`);
    const sent = at[n - 1];
    const undone = reset && n > 1;
    assert.deepEqual([r.seen, r.sent], [[...at.slice(0, n), ...(undone ? [sent] : [])], sent + (undone ? 1 : 0)], `line ${n} could not be written, so its step is not sent, and not signed again; ${r.err.message}`);
  }
}

/** Count the signatures of a fake EVM client (test/swap-evm-helpers.js fakeChain): { signed, sent }. */
export function counted(c, state) {
  let signed = 0;
  const real = c.wallet.signTransaction;
  c.wallet.signTransaction = async (...args) => {
    signed += 1;
    return real.apply(c.wallet, args);
  };
  return { signed: () => signed, sent: () => state.hashes.length };
}
