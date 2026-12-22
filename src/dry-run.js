// Which commands `--dry-run` works on. The flag is read once for the whole command line, so without this every command would accept
// it, whether or not its code does anything with it: up to v0.6.7 `perps open --dry-run` placed a real order. This is an ALLOW list:
// a command that is on neither list refuses the flag, so one added later refuses until someone has read its code up to the point
// where it signs and put it here. bin/sato-agent.js asks before anything is read, requested, written or signed.

/** These stop before they sign a payment, spend, or save anything as done (test/dry-run.test.js names the tests that hold them to it). */
export const DRY_RUN_HONOURED = Object.freeze(["send", "pay", "swap", "bridge", "buy", "checkout", "order", "giftcard buy", "passport set-wallet"]);

/** These only look, with or without the flag: it changes nothing here, and refusing it would only break an agent that adds it by habit. */
export const DRY_RUN_IGNORED = Object.freeze([
  ...["help", "address", "balance", "token", "check", "recommend", "history", "proof", "status", "doctor", "orders", "order --available", "backup"],
  ...["policy", "policy show", "settings", "settings show", "passport status", "referral show", "referral share-text", "bridge status"],
  ...["giftcard search", "giftcard detail", "giftcard status", "perps status", "perps orders", "perps positions"],
]);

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

/** What running it for real does, for the commands that trade. */
const REAL = Object.freeze({
  "perps open": "Without --dry-run it places a real order.",
  "perps close": "Without --dry-run it sends real orders that close the position.",
  "perps close-all": "Without --dry-run it sends real orders that close every position.",
});

/** The command as the lists above name it. An extra word after a command that takes no subcommand is not part of its name. */
export function dryRunName([cmd = "help", sub] = [], flags = {}) {
  if (cmd === "bridge" && sub === "status") return "bridge status";
  if (cmd === "order" && flags.available) return "order --available";
  if (cmd === "backup" && flags.reveal) return "backup --reveal";
  return GROUPS.includes(cmd) && sub !== undefined ? `${cmd} ${sub}` : cmd;
}

// "—dry-run" (a chat app joins the two dashes), "dry-run", or "--dry-run" after a bare "--": plain words to the parser, not the flag.
const LOOKALIKE = /^[\p{Pd}\u2212]*dry[\p{Pd}\u2212_]?run(=.*)?$/iu;

/** Why this command line must not run, as one line for the usage error; null when it may. */
export function dryRunRefusal(positionals, flags) {
  const name = dryRunName(positionals, flags);
  if (DRY_RUN_IGNORED.includes(name)) return null;
  const word = positionals.slice(1).find((w) => LOOKALIKE.test(w));
  if (!flags["dry-run"] && word === undefined) return null;
  if (DRY_RUN_HONOURED.includes(name)) {
    if (word === undefined) return null;
    return `"${word}" was not read as the --dry-run flag, so this would have run for real. Nothing was done. Type --dry-run with two plain hyphens, and not after a bare "--".`;
  }
  const look = Object.hasOwn(LOOK, positionals[0]) ? LOOK[positionals[0]].map((c) => `\`${c}\``) : [];
  return [
    `\`sato-agent ${name}\` has no dry run. Nothing was done: nothing was read, sent, saved or signed.`,
    Object.hasOwn(REAL, name) ? REAL[name] : "",
    look.length ? `To look without changing anything: ${look.join(", ").replace(/, ([^,]*)$/, " and $1")}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}
