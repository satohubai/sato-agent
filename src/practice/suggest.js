// In practice mode every command the kit suggests has to act on the practice folder: a suggestion without --practice, followed as
// printed, changes the real one. The messages that name commands are written all over the kit, so the flag is added here, where
// text leaves the program (bin/sato-agent.js, src/machine.js, src/mcp/invoke.js, src/report/cli.js). Outside practice nothing
// is touched.
//
// Other people's words are left as written, but only in data, and only where their own words surround the command. An error, a
// refusal, a next step or a line on stderr always takes the flag: when unsure, the flag is added. A command this kit builds from
// parts takes it where it is built (argsInPractice), so no text of anyone's can take it off.

import { COMMANDS } from "../commands.js";
import { isPractice } from "../store.js";
import { writtenByOthers } from "../text.js";

/** These open nothing in the wallet's folder, or (`practice …`) always mean the practice one: they stay as written. */
const AS_IS = /^(help|version|chains|price|research|search|resource|skills|preflight|install-steps|plan|agents|changes|find-service|add|create|practice)( |$)/;

const NAMES = COMMANDS.map((c) => c.name).sort((a, b) => b.length - a.length);
/** `sato-agent <command>`. Not `sato-agent mcp:` (the start of a log line) or `sato-agent@0.8.0` (a package). */
const SUGGESTION = new RegExp(`(?<![\\w./@-])sato-agent (${NAMES.join("|")})(?![\\w:-])`, "g");
const FLAGGED = /(^|\s)--practice(?![\w-])/;

// A command line that is refused, and the commands that need no wallet, read no file of the agent: for them only the flag counts.
let mayLook = true;
export const lookAtFolder = (yes) => {
  mayLook = yes;
};
/** Is this a practice run? */
export const practising = () => process.env.SATO_AGENT_PRACTICE === "1" || (mayLook && isPractice());
/** For the few sentences that name a command without `sato-agent` (src/cli/payments.js, src/cli/policy-text.js, src/doctor.js). */
export const practiceFlag = () => (practising() ? " --practice" : "");

/** The positions in `text` that are inside something somebody else wrote. */
function theirs(text) {
  const spans = [];
  for (const words of writtenByOthers()) for (let i = text.indexOf(words); i !== -1; i = text.indexOf(words, i + 1)) spans.push([i, i + words.length]);
  return (at) => spans.some(([from, to]) => at >= from && at < to);
}

/**
 * `text` with every suggested command acting on the practice folder. `on`: is this a practice run; asked only when there is a
 * command to rewrite. `ours`: the text is this kit's own error, refusal or next step, so nothing in it is left out as somebody
 * else's. A command in backticks gets the flag at its end, any other right after its name, and always before a ` -- `.
 */
export function inPractice(text, on, ours = false) {
  if (typeof text !== "string" || !text.includes("sato-agent ")) return text;
  let skip = ours ? () => false : null;
  let out = "";
  let done = 0;
  for (const m of text.matchAll(SUGGESTION)) {
    const [whole, name] = m;
    const end = m.index + whole.length;
    if (m.index < done || AS_IS.test(name)) continue;
    if (!(on ??= practising())) return text;
    if ((skip ??= theirs(text))(m.index)) continue;
    const close = text.slice(end).search(/[`\n]/);
    const quoted = text[m.index - 1] === "`" && text[end + close] === "`" && close !== -1;
    const rest = text.slice(end, close === -1 ? text.length : end + close);
    if (FLAGGED.test(rest)) continue;
    // `init` makes a real wallet; what a practice run needs is the practice folder.
    if (name === "init" && !/^ +-/.test(rest)) {
      out += `${text.slice(done, m.index)}sato-agent practice start`;
      done = end;
      continue;
    }
    const dashes = rest.search(/ --( |$)/);
    const at = !quoted ? end : end + (dashes === -1 ? close : dashes);
    out += `${text.slice(done, at)} --practice`;
    done = at;
  }
  return done ? out + text.slice(done) : text;
}

/** The same for a command given as a list of words (`next.args`, `pay_request.argv`). */
export function argsInPractice(args, on) {
  const line = args.join(" ");
  const name = NAMES.find((n) => line === n || line.startsWith(`${n} `));
  // A flag counts only before ` -- `: after it, the same letters are a value.
  const flags = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
  if (!name || AS_IS.test(name) || flags.includes("--practice") || !(on ??= practising())) return args;
  if (name === "init" && args.length === 1) return ["practice", "start"];
  const at = name.split(" ").length;
  return [...args.slice(0, at), "--practice", ...args.slice(at)];
}

/** The fields of a `--json` document that hold what this kit itself says went wrong, and what to do next. */
const OURS = new Set(["refused", "error", "sato_agent", "needs_approval"]);

/** A finished `--json` document: every string in it, and the two places that give a command as a list of words. */
export function documentInPractice(document, on) {
  const walk = (value, key, ours) => {
    if (typeof value === "string") return inPractice(value, on, ours);
    if (Array.isArray(value)) return (key === "next.args" || key === "pay_request.argv" ? argsInPractice(value, on) : value).map((v) => walk(v, undefined, ours));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k === "args" && key === "next" ? "next.args" : k === "argv" && key === "pay_request" ? "pay_request.argv" : k, ours || OURS.has(k))]));
    return value;
  };
  return walk(document);
}
