// The one look at the whole command line before a command runs: bin/sato-agent.js asks here before anything is read, requested,
// written or signed. Two mistakes are stopped, because both turned "show me first" into the real thing:
//   1. `--dry-run` on a command that has no dry run. The flag is read once for the whole command line, so every command accepted
//      it, whether or not its code did anything with it: up to v0.6.7 `perps open --dry-run` placed a real order. The first list
//      below is an ALLOW list: a command on neither list refuses the flag, so one added later refuses until someone has read its
//      code up to the point where it signs and put it here.
//   2. A word nobody reads. Commands dropped leftover words, so "perps close-all dry run" or "—dry-run" (a chat app joins the two
//      dashes) closed every position. WORDS says how many words each command reads; one more stops it.

import { clean } from "./text.js";

/** These stop before they sign a payment, spend, or save anything as done (test/dry-run.test.js names the tests that hold them to it). */
export const DRY_RUN_HONOURED = Object.freeze(["send", "pay", "swap", "bridge", "buy", "checkout", "order", "giftcard buy", "passport set-wallet"]);

/**
 * These do the same with or without the flag, and refusing it would only break an agent that adds it by habit. They spend nothing.
 * All only look, with two exceptions the flag does not change either: `giftcard search`, `detail` and `status` sign in to Bitrefill
 * when there is no valid session (a sign-in message, a session file, a `signin` row in the ledger), and `bridge status` can update
 * the row of the bridge it asks about.
 */
export const DRY_RUN_IGNORED = Object.freeze([
  ...["help", "address", "balance", "price", "token", "check", "recommend", "history", "proof", "status", "doctor", "orders", "order --available", "backup"],
  ...["policy", "policy show", "settings", "settings show", "passport status", "referral show", "referral share-text", "bridge status"],
  ...["giftcard search", "giftcard detail", "giftcard status", "perps status", "perps orders", "perps positions"],
]);

/**
 * How many words may follow the command's name, for the commands whose own code never looks at the rest. The others that act (bridge,
 * buy, checkout, order, giftcard buy, join, passport, referral, unpause) refuse an extra word themselves, with their own usage line;
 * the walk in test/dry-run.test.js fails for a command that does neither.
 */
const WORDS = Object.freeze({
  ...{ send: 0, swap: 0, register: 0, pay: 1 },
  ...{ "perps open": 0, "perps close": 0, "perps close-all": 0, "perps enable": 0, "perps revoke": 0, "perps status": 0, "perps orders": 0, "perps positions": 0 },
  ...{ init: 0, restore: 0, repair: 0, "backup --reveal": 0, "policy set": 0, "policy cancel": 0, "settings set": 0 },
});

const GROUPS = ["policy", "settings", "passport", "referral", "giftcard", "perps"];

/** The read-only commands that show the state a refused command would have changed. */
const LOOK = Object.freeze({
  perps: ["perps status", "perps positions", "perps orders"],
  policy: ["policy show"],
  settings: ["settings show"],
  passport: ["passport status"],
  join: ["passport status"],
  register: ["history"],
  referral: ["referral show"],
  unpause: ["status"],
  repair: ["status"],
  init: ["address"],
});

/** What running it for real does, for perps. */
const REAL = Object.freeze({
  "perps open": "Without --dry-run it places a real order.",
  "perps close": "Without --dry-run it sends real orders that close the position.",
  "perps close-all": "Without --dry-run it sends real orders that close every position.",
  "perps enable": "Without --dry-run it acts for real: it approves Sato Hub's fee and a trading key on Hyperliquid, each after the owner's code.",
  "perps revoke": "Without --dry-run it revokes for real, at once, and asks for no code.",
});

const DONE = "Nothing was done: nothing was read, sent, saved or signed.";
const ASK = "Do not run it without --dry-run unless the owner says yes to the real action.";

/** The command as the lists above name it. An extra word after a command that takes no subcommand is not part of its name. */
export function dryRunName([cmd = "help", sub] = [], flags = {}) {
  if (cmd === "bridge" && sub === "status") return "bridge status";
  if (cmd === "order" && flags.available) return "order --available";
  if (cmd === "backup" && flags.reveal) return "backup --reveal";
  return GROUPS.includes(cmd) && sub !== undefined ? `${cmd} ${sub}` : cmd;
}

// What is left of --dry-run when it reached the parser as a plain word or as an option's value: "—dry-run", "[--dry-run]", "dry run",
// "—dry-run." and so on. It counts at the start of a word or value, or at its end after a space and a dash ("1a2b3c4d —dry-run"), so a
// link that contains dry-run does not. In the options that hold free text it counts only when it is the whole value.
const START = /^[^\p{L}\p{N}]*dry[^\p{L}\p{N}]*run(?![\p{L}\p{N}])(?:=\w*|[^\p{L}\p{N}]*)/iu;
const HALF = /^[^\p{L}\p{N}]*[\p{Pd}\u2212][^\p{L}\p{N}]*dry$/iu;
const END = /\s[^\p{L}\p{N}]*[\p{Pd}\u2212][^\p{L}\p{N}]*dry[^\p{L}\p{N}]*run[^\p{L}\p{N}]*$/iu;
const WHOLE = /^[^\p{L}\p{N}]*[\p{Pd}\u2212][^\p{L}\p{N}]*dry[^\p{L}\p{N}]*run[^\p{L}\p{N}]*$/iu;
const FREE_TEXT = ["name", "description", "image", "service", "data", "header", "ship-name", "ship-line1", "ship-line2", "ship-city"];

/** The mangled flag in these words (alone, or as two words in a row) or option values, as it was typed; undefined when there is none. */
function mangledFlag(words, tokens) {
  const values = tokens.filter((t) => t.kind === "option" && typeof t.value === "string");
  const free = values.filter((t) => FREE_TEXT.includes(t.name));
  const other = [...words, ...words.slice(1).map((w, i) => `${words[i]} ${w}`), ...values.filter((t) => !free.includes(t)).map((t) => t.value)];
  // Only the first and last 40 characters are looked at: these patterns take very long on a long run of spaces or dashes.
  const inOther = (w) => START.exec(w.slice(0, 40)) ?? HALF.exec(w.slice(0, 40)) ?? END.exec(w.slice(-40));
  const inFree = (v) => (v.length > 40 ? null : WHOLE.exec(v));
  const found = [...other.map(inOther), ...free.map((t) => inFree(t.value))].find(Boolean);
  return found && `"${clean(found[0], 40)}"`;
}

/** An extra word for the message, unless it could be part of the owner's shipping address, a backup or a key. */
function shown(word, name) {
  const secret = ["settings set", "restore", "init", "backup --reveal"].includes(name) || /[0-9a-f]{64}|[1-9A-HJ-NP-Za-km-z]{43}/i.test(word);
  return secret ? "An extra word (not shown: it could be part of an address or a key)" : `"${clean(word, 40)}"`;
}

/**
 * Why this command line must not run, as one line for the usage error (at most 500 characters); null when it may. `tokens` are
 * parseArgs' own: they hold every value of an option given twice, not only the last.
 */
export function commandLineRefusal(positionals, flags, tokens = []) {
  const name = dryRunName(positionals, flags);
  const command = `\`sato-agent ${clean(name, 40)}\``;
  const looks = DRY_RUN_IGNORED.includes(name);
  const honoured = DRY_RUN_HONOURED.includes(name);
  const asked = Boolean(flags["dry-run"]);
  const mangled = looks || asked ? undefined : mangledFlag(positionals.slice(1), tokens);

  if (honoured && mangled) {
    return `${mangled} was not read as the --dry-run flag, so this would have run for real. ${DONE} Type --dry-run with two plain hyphens, as a word of its own and not after a bare "--". ${ASK}`;
  }
  if (!looks && !honoured && (asked || mangled)) {
    const look = Object.hasOwn(LOOK, positionals[0]) ? LOOK[positionals[0]].map((c) => `\`${c}\``) : [];
    return [
      `${mangled ? `${mangled} looks like --dry-run, and ` : ""}${command} has no dry run. ${DONE}`,
      Object.hasOwn(REAL, name) ? REAL[name] : "",
      look.length ? `To look without changing anything: ${look.join(", ").replace(/, ([^,]*)$/, " and $1")}.` : "",
      ASK,
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (!Object.hasOwn(WORDS, name)) return null;
  const extra = positionals[(GROUPS.includes(positionals[0]) ? 2 : 1) + WORDS[name]];
  if (extra === undefined) return null;
  return [
    `${shown(extra, name)} was not understood. ${DONE}`,
    `${command} takes ${WORDS[name] ? "one link and nothing after it" : "no extra words"}. An option starts with two plain hyphens; a value with spaces needs quotes.`,
    looks ? "" : "Do not drop the word and run it for real unless the owner says yes to that.",
  ]
    .filter(Boolean)
    .join(" ");
}
