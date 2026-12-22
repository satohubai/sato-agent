// Which modules this agent has right now, read before anything else is: before the wallet, the ledger, an approval or the network.
//
// It opens policy.json (where the choice is) and integrity.json (the seal that vouches for it), and nothing more. The seal also says, for
// good, that a choice was made (`modules_chosen`). The ledger is read only when there is no policy or it does not match its seal, and is
// believed only while it matches the seal too (choiceMade in src/integrity.js): a folder that lost the choice, or whose files can no longer
// say that nobody made one, is refused, and a folder where nobody ever chose behaves as it did before modules existed.

import fs from "node:fs";
import { createHash } from "node:crypto";
import { Refused } from "./errors.js";
import { moduleRefusal, modulesInForce, modulesOf, speaksOfModules, unreadableRefusal, validModules } from "./modules.js";
import { paths } from "./store.js";

const NONE = Object.freeze({ chosen: null, waiting: null, unreadable: null });

/** The file's text, null when there is none, undefined when it is there and cannot be opened. */
function textOf(path) {
  try {
    return fs.readFileSync(path, "utf8");
  } catch (err) {
    return err.code === "ENOENT" || err.code === "ENOTDIR" ? null : undefined;
  }
}

function objectOf(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One read of the two files: the policy (undefined = damaged), whether the seal vouches for what was read, whether it says that modules
 * were chosen (`marked`), and whether a wallet file is here that it does not name (`stray`; the file is only looked for, never opened).
 */
function readBoth() {
  const text = textOf(paths.policy());
  const sealText = textOf(paths.integrity());
  const seal = typeof sealText === "string" ? objectOf(sealText) : sealText;
  const digest = typeof text === "string" ? createHash("sha256").update(text).digest("hex") : null;
  return { text, sealed: sealText !== null, marked: Boolean(seal?.modules_chosen), stray: !seal?.wallet && fs.existsSync(paths.wallet()), policy: typeof text === "string" ? objectOf(text) : text, vouched: text !== undefined && Boolean(seal) && digest === (seal.policy_sha256 ?? null) };
}

/**
 * The owner's choice in force now:
 *   chosen      the modules, or null when none were ever chosen (then every command is there, as before)
 *   waiting     a wider choice that was asked for and is not in force yet
 *   unreadable  the path of policy.json, when a choice was made and cannot be relied on (also when a repair removed it)
 * `look`: for `help`, which changes nothing: it takes no lock.
 */
export async function moduleState({ now = Date.now(), look = false } = {}) {
  const unreadable = { ...NONE, unreadable: paths.policy() };
  let r = readBoth();
  if (!r.vouched || !r.policy) {
    // A new folder: nothing here, so nobody chose anything (and nothing is created).
    if (r.text === null && !r.sealed && !r.stray && textOf(paths.ledger()) === null) return NONE;
    // No limits yet, as the seal says: `help` does not load the ledger's code for that.
    if (look && r.vouched && !r.marked && !r.stray) return NONE;
    let choice;
    // A change being written right now looks the same for a moment, so read again under the lock that a writer holds.
    try {
      const { choiceMade, withLedgerLock } = await import("./integrity.js");
      const again = () => {
        r = readBoth();
        choice = r.vouched && r.policy ? undefined : choiceMade();
      };
      if (look) {
        again();
        if (choice) await new Promise((done) => setTimeout(done, 50)).then(again);
      } else withLedgerLock(again);
    } catch {
      return unreadable;
    }
    // Nobody chose modules here: the spending rules already refuse a file that does not match its seal (src/policy.js).
    if (choice !== undefined) return choice ? unreadable : NONE;
  }
  if (!speaksOfModules(r.policy)) return r.marked || r.stray ? unreadable : NONE;
  const { modules, waiting } = modulesInForce(r.policy, now);
  if (modules === undefined) return NONE;
  return validModules(modules) ? { chosen: modulesOf({ modules }), waiting, unreadable: null } : unreadable;
}

/** The error for something that needs `needs` (src/modules.js modulesFor), or null when it may go on. Reads nothing when it needs none. */
export async function grantProblem(needs, options) {
  if (!needs.length) return null;
  const state = await moduleState(options);
  if (state.unreadable) return new Refused([unreadableRefusal(state.unreadable)]);
  const refusal = state.chosen && moduleRefusal(needs, state.chosen, state.waiting);
  return refusal ? new Refused([refusal]) : null;
}

/** Throws that error. For the moments after the door: an approval about to be used, a flag that turned up on standard input. */
export async function requireModules(needs, options) {
  const problem = await grantProblem(needs, options);
  if (problem) throw problem;
}
