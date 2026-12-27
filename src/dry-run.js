// The one look at the whole command line before a command runs: bin/sato-agent.js asks here before anything is read, requested,
// written or signed. Three mistakes are stopped, because each turned "show me first", or less than was meant, into the real thing:
//   1. `--dry-run` on a command that has no dry run. The flag is read once for the whole command line, so every command accepted
//      it, whether or not its code did anything with it: up to v0.6.7 `perps open --dry-run` placed a real order.
//   2. A word nobody reads. Commands dropped leftover words, so "perps close-all dry run" or "—dry-run" (a chat app joins the two
//      dashes) closed every position.
//   3. `--market` on `perps close-all`, which closes every position and never reads it.
// How a command handles the flag, and how many words it reads, is in its row in src/commands.js. A command with no row refuses the flag.

import { COMMANDS, commandForm } from "./commands.js";
import { clean } from "./text.js";

/** The first words that only name a group (`perps`, `giftcard`), for naming a subcommand nobody listed. */
const GROUPS = new Set(COMMANDS.filter((c) => c.name.includes(" ")).map((c) => c.name.split(" ")[0]));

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
  stop: ["status"],
  resume: ["status"],
  repair: ["status"],
  reconcile: ["status", "history"],
  init: ["address"],
});

/** What running it for real does, for perps. */
const REAL = Object.freeze({
  "perps close-all": "Without --dry-run it sends real orders that close every position.",
  "perps setup": "Without --dry-run it acts for real: it saves the owner's perps limits, then approves Sato Hub's fee and a trading key on Hyperliquid, each after the owner's code.",
  "perps enable": "Without --dry-run it acts for real: it approves Sato Hub's fee and a trading key on Hyperliquid, each after the owner's code.",
  "perps revoke": "Without --dry-run it revokes for real, at once, and asks for no code.",
});

const DONE = "Nothing was done: nothing was read, sent, saved or signed.";
const ASK = "Do not run it without --dry-run unless the owner says yes to the real action.";

// What is left of --dry-run when it reached the parser as a plain word or as an option's value: "—dry-run", "[--dry-run]", "dry run",
// "—dry-run." and so on. It counts at the start of a word or value, or at its end after a space and a dash ("1a2b3c4d —dry-run"), so a
// link that contains dry-run does not.
const START = /^[^\p{L}\p{N}]*dry[^\p{L}\p{N}]*run(?![\p{L}\p{N}])(?:=\w*|[^\p{L}\p{N}]*)/iu;
const HALF = /^[^\p{L}\p{N}]*[\p{Pd}\u2212][^\p{L}\p{N}]*dry$/iu;
const END = /\s[^\p{L}\p{N}]*[\p{Pd}\u2212][^\p{L}\p{N}]*dry[^\p{L}\p{N}]*run[^\p{L}\p{N}]*$/iu;
// An option that holds free text may mention a dry run, so there it counts only as the whole value or as its last word, and only with a
// dash in front (at the end, a dash that touches the word: "My agent —dry-run"). `--name "Dry Run"` is allowed: the flag, however it was
// mangled, always keeps a dash, and an agent, or a town (Dry Run, Pennsylvania), can really have that name.
const WHOLE = /^[^\p{L}\p{N}]*[\p{Pd}\u2212][^\p{L}\p{N}]*dry[^\p{L}\p{N}]*run[^\p{L}\p{N}]*$/iu;
const LAST = /\s[\p{Pd}\u2212]+dry[\s\p{Pd}\u2212_]*run(?:=\w*)?[.\s]*$/iu;
const FREE_TEXT = ["name", "description", "image", "service", "data", "header", "ship-name", "ship-line1", "ship-line2", "ship-city"];

/** The mangled flag in these words (alone, or as two words in a row) or option values, as it was typed; undefined when there is none. */
function mangledFlag(words, tokens) {
  const values = tokens.filter((t) => t.kind === "option" && typeof t.value === "string");
  const free = values.filter((t) => FREE_TEXT.includes(t.name));
  const other = [...words, ...words.slice(1).map((w, i) => `${words[i]} ${w}`), ...values.filter((t) => !free.includes(t)).map((t) => t.value)];
  // Only the first and last 40 characters are looked at: these patterns take very long on a long run of spaces or dashes.
  const inOther = (w) => START.exec(w.slice(0, 40)) ?? HALF.exec(w.slice(0, 40)) ?? END.exec(w.slice(-40));
  const inFree = (v) => (v.length > 40 ? null : WHOLE.exec(v)) ?? LAST.exec(v.slice(-40));
  const found = [...other.map(inOther), ...free.map((t) => inFree(t.value))].find(Boolean);
  return found && shownWord(found[0].trim(), "A word (not shown: it could be part of a key)");
}

/** Could this hold a key or an address? 32 letters and digits (or base64's + and /) in a row. */
export const KEY_SHAPED = /[0-9a-z+/]{32}|organizations\/|apiKeys\/|PRIVATE KEY|eyJ[\w-]{8}/i; // the last four: an exchange API key or its token
/** Something typed, in quotes for a message; `instead` when it could hold a key or an address. */
export const shownWord = (word, instead = "(not shown: it could be a key)") => (KEY_SHAPED.test(word) ? instead : `"${clean(word, 40)}"`);

/** An extra word for the message, unless it could be part of the owner's shipping address, a backup or a key. */
function extraWord(word, name) {
  const hidden = "An extra word (not shown: it could be part of an address or a key)";
  return ["settings set", "restore", "init", "init --import", "backup --reveal"].includes(name) ? hidden : shownWord(word, hidden);
}

/**
 * Why this command line must not run, as one line for the usage error (at most 500 characters); null when it may. `tokens` are
 * parseArgs' own: they hold every value of an option given twice, not only the last.
 */
export const commandLineRefusal = (positionals, flags, tokens = []) => commandLineProblem(positionals, flags, tokens)?.message ?? null;

/** The same, with the `error.code` of `--json` for it: `{ code, message }` or null. */
export function commandLineProblem(positionals, flags, tokens = []) {
  const [cmd = "help", sub] = positionals;
  const problem = (code, message) => ({ code, message });
  const form = commandForm(positionals, flags);
  // `research` with no topic, or one it does not know, asks nothing and signs nothing. It says what it takes without repeating what was
  // typed, which could be a recovery phrase; the sentences below would repeat it.
  if (cmd === "research" && !form) return null;
  const name = form?.name ?? (GROUPS.has(cmd) && sub !== undefined ? `${cmd} ${sub}` : cmd);
  const command = KEY_SHAPED.test(name) ? "This command (its name is not shown: it could be a key)" : `\`sato-agent ${clean(name, 40)}\``;
  const looks = form?.dry === "same";
  const honoured = form?.dry === "honoured";
  const asked = Boolean(flags["dry-run"]);
  const mangled = looks || asked ? undefined : mangledFlag(positionals.slice(1), tokens);

  if (honoured && mangled) {
    return problem("mistyped_flag", `${mangled} was not read as the --dry-run flag, so this would have run for real. ${DONE} Type --dry-run with two plain hyphens, as a word of its own and not after a bare "--". ${ASK}`);
  }
  if (!looks && !honoured && (asked || mangled)) {
    const look = Object.hasOwn(LOOK, cmd) ? LOOK[cmd].map((c) => `\`${c}\``) : [];
    return problem(
      mangled ? "mistyped_flag" : "unsupported_flag",
      [
        `${mangled ? `${mangled} looks like --dry-run, and ` : ""}${command} has no dry run. ${DONE}`,
        Object.hasOwn(REAL, name) ? REAL[name] : "",
        look.length ? `To look without changing anything: ${look.join(", ").replace(/, ([^,]*)$/, " and $1")}.` : "",
        ASK,
      ]
        .filter(Boolean)
        .join(" "),
    );
  }
  if (name === "perps close-all" && flags.market !== undefined) {
    return problem("unsupported_flag", `${command} closes every position and does not read --market. ${DONE} To close one position: \`perps close --market <market>\`. Do not run it without --market unless the owner says yes to closing every position.`);
  }
  if (!form || form.words === null) return null; // a command nobody listed says so itself
  const extra = positionals[form.read + form.words];
  if (extra === undefined) return null;
  return problem(
    "extra_argument",
    [
      `${extraWord(extra, name)} was not understood. ${DONE}`,
      `${command} takes ${form.words ? "one word (a link, an id, a name or an address) and nothing after it" : "no extra words"}. An option starts with two plain hyphens; a value with spaces needs quotes.`,
      looks ? "" : "Do not drop the word and run it for real unless the owner says yes to that.",
    ]
      .filter(Boolean)
      .join(" "),
  );
}
