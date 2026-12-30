// The limits an upgraded agent still has, said once.
//
// Before v0.8.0 an agent could not trade until limits were set, so many folders carry numbers their owner never chose to keep. They still
// apply. The first command that can change something in such a folder is followed by each one, with the command that removes it, on
// stderr (not a look or a dry run, which write no file, nor an error, whose own next step comes last). Then
// `limits-shown.json` is written and it is never said again. A folder that had no limits file when this version first changed something
// in it gets the same marker, so limits set with this version are never called old ones. It changes no limit and never stops a command.
// A run whose stderr nobody reads (an MCP tool call, an automation) says and marks nothing: the next command a person sees does.

import fs from "node:fs";
import { join } from "node:path";
import { carriedLimitLines } from "./cli/policy-text.js";
import { peekSeal } from "./integrity.js";
import { loadPolicy } from "./policy.js";
import { home, paths, writePrivate } from "./store.js";

const unseen = () => process.env.SATO_AGENT_MCP === "1" || process.env.SATO_AGENT_UNSEEN === "1";
const marker = () => join(home(), "limits-shown.json");
const mark = (shown) => writePrivate(marker(), `${JSON.stringify({ shown })}\n`, { atomic: true });

/**
 * Before a command that can change something. A look: nothing is written, said or locked. Never throws. Returns { newFolder, lines }:
 * whether the folder had no limits file, and the carried limits still to be said (null: nothing to say or to mark).
 */
export function findCarriedLimits() {
  try {
    if (fs.existsSync(marker())) return { newFolder: false, lines: null };
    if (!fs.existsSync(paths.policy())) return { newFolder: true, lines: null };
    // Limits changed outside the kit freeze spending: the command says so, and nothing is said or marked here.
    const seal = peekSeal();
    if (seal.problems.length) return { newFolder: false, lines: null };
    // The same for a wallet file no seal names: everything that spends is refused until the owner's repair, which speaks first.
    if (seal.sealed && !seal.wallet && fs.existsSync(paths.wallet())) return { newFolder: false, lines: null };
    return { newFolder: false, lines: carriedLimitLines(loadPolicy({ unverified: true })) };
  } catch {
    return { newFolder: false, lines: null }; // never a reason for a command to fail
  }
}

/** After that command: says, once per folder, those of the lines found before it that still hold. Never throws. */
export function sayCarriedLimits(before, say) {
  try {
    if (!before || unseen() || fs.existsSync(marker())) return;
    const now = carriedLimitLines(loadPolicy({ unverified: true })); // `policy set` may have changed or removed some, or added new ones
    const lines = before.filter((l) => now.includes(l));
    mark(lines.length);
    if (lines.length) say(["This agent was set up with an older version, and these limits still apply. Since v0.8.0 every limit is optional:", ...lines.map((l) => `  - ${l}`), "This is shown once. `sato-agent policy show` lists them at any time."].join("\n"));
  } catch {
    /* never a reason for a command to fail */
  }
}

/**
 * After a command that can change something, in a folder that had no limits file before it. Never throws, and creates no folder.
 * `stopped`: the command ended with an error, so the folder is only marked when that command saved limits first (`perps setup`).
 * `repair` and `restore` bring back limits that may be old ones: they mark nothing, and the next command names them.
 */
export function noCarriedLimits({ command, stopped = false } = {}) {
  try {
    if (["repair", "restore"].includes(command) || (stopped && !fs.existsSync(paths.policy()))) return;
    if (fs.existsSync(home()) && !fs.existsSync(marker())) mark(0);
  } catch {
    /* nothing to do */
  }
}
