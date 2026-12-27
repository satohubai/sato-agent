// `--json`: one document on standard output for every command, errors included.
//
// The document is what the command already printed, plus one field of its own, `sato_agent`: the result word, the exit code, the
// error (src/errors.js errorShape) and ONE next step the agent may take, or that the owner must act. Nothing else is renamed or removed.
//
// The commands hand their fields to `set`; `finish` or `fail` write the document once, at the end, with the exit code the process
// really ends with. A run that ends without either (a crash, an unsettled promise) still gets a document from the exit hook, with the
// result `unknown`. A run that is killed prints nothing: the README says to read that as unknown too.
//
// What never goes in it: a private key, an owner's one-time approval code (a host that keeps JSON would keep a code that works), and the
// address of the owner's own RPC beyond its host (src/rpc-redact.js).
// The wallet's backup and restore do not use the general path at all: only the fields listed in RECOVERY_FIELDS leave them.

import { COMMANDS, HISTORY, LEDGER_GONE, findCommand, isDryRun, lookAt, onlyLooks } from "./commands.js";
import { EXIT_CODES, errorShape } from "./errors.js";
import { PASSPORT_UNDECIDED } from "./facts.js";
import { hideRpc } from "./rpc-redact.js";

export const SCHEMA = 1;

/** All that `backup` and `restore` may say in JSON. Their errors are told on stderr, for the owner. */
const RECOVERY_FIELDS = Object.freeze({
  backup: ["reveal", "keys_in_json", "written", "file", "evm_address", "solana_address", "refused"],
  "keys migrate": ["moved", "already", "key_store", "old_copy_removed", "trading_keys", "trading_key_note", "preview", "evm_address", "solana_address", "refused"],
  restore: ["restored", "already", "base", "solana", "paused_until", "refused"],
});

/** A field with one of these names holds a key. No command puts one in its output; if one ever does, the value stays out. */
const KEY_FIELD = /private_?key|secret_?key|mnemonic|seed_?phrase/i;
/** Something that looks like a private key, among what was typed: 64 hex characters, or 64 bytes in base58 or base64. */
const KEY_LIKE = /(?<![0-9a-z])(?:0x)?[0-9a-f]{64}(?![0-9a-z])|(?<![0-9a-z])[1-9A-HJ-NP-Za-km-z]{80,90}(?![0-9a-z])|[A-Za-z0-9+/]{86}==/gi;
/** This much of the start of a typed key is enough to take out: a message can quote it cut short, or in lower case. */
const KEY_START = 12;

/** Was `--json` typed? Read before the arguments are parsed, so an argument that does not parse is reported in JSON too. */
export function wantsJson(argv) {
  const end = argv.indexOf("--");
  return (end === -1 ? argv : argv.slice(0, end)).some((a) => a === "--json" || a.startsWith("--json="));
}

export const USAGE_HINT = "`sato-agent help --json` lists the commands and how each one is written.";

/** A server gave no usable answer, before anything was signed: a refusal or an error, depending on where the swap was. */
const NO_ANSWER = ["sato_quote_unavailable", "sato_no_quote", "solana_swap.rpc_rate_limited", "solana_swap.rpc_unavailable"];
/** Refusals that end by themselves or on a fresh answer. Only when this run had signed nothing before one may the command be run again. */
const RUN_AGAIN = new Set([...NO_ANSWER, "plan_expired", "sato_plan_unavailable", "hl_legal_check_unavailable", "check_unavailable", "answer_too_old", "answer_dated_ahead"]);
/** This agent's own folder does not match its seal (src/integrity.js, src/policy.js, src/perps/setup.js). */
const FROZEN = new Set(["wallet_tampered", "wallet_missing", "policy_tampered", "policy_unreadable", "policy_invalid", "modules_unreadable", "ledger_tampered", "ledger_unreadable", "perps_tampered", "repair_first"]);

const agent = (action, args, message) => ({ by: "agent", action, args, message });
const owner = (action, message) => ({ by: "owner", action, args: null, message });

/** An allowance this run signed is still open. `where`: the field that holds the sentence. */
const allowanceOpen = (where) => owner("allowance_open", `An approval this run signed is still open. \`${where}\` names the contract that holds it. Show the owner that sentence and stop; the owner decides about it.`);

/**
 * The one next step after a refusal. Never a way round it: not another limit, amount, address or command. `look`: the read-only step
 * that takes the place of "run it again" when an earlier run with the same code may have gone through.
 */
function afterRefusal(refusals, look) {
  const rules = refusals.map((r) => String(r.rule));
  if (rules.includes("backup_keys_not_in_json")) return owner("show_backup", "Only when the owner asks for the backup: the command in `refused[0].command` prints it as text, for the owner to read.");
  if (rules.includes("kit_stopped")) return owner("decide_stop", "The kit is stopped in this folder. Tell the owner, and do not look for another way to do it. Ending the stop is the owner's decision.");
  if (rules.some((r) => FROZEN.has(r))) return owner("decide_repair", "The folder does not match its seal. Show the owner every line of `refused` and stop. What happens next is the owner's decision.");
  if (rules.includes(PASSPORT_UNDECIDED)) {
    const { include, leave_out } = refusals.find((r) => r.rule === PASSPORT_UNDECIDED).choices;
    return owner("choose_passport", `Show the owner the sentence in \`refused\` and ask which it is; only the owner knows. Then run the command for that answer.\nTo include the saved passport: ${include.command}\nTo leave it out: ${leave_out.command}`);
  }
  const outside = refusals.find((r) => r.rule === "module_not_enabled");
  if (outside) return owner("choose_modules", `The owner did not choose the module this needs. Tell the owner, and do not look for another way to do it. Only the owner can add it, and it takes effect after the kit's wait for a raise: ${outside.command}`);
  if (rules.includes("spending_paused")) return owner("wait_or_decide", "Spending is paused. Tell the owner until when (`refused`). It ends by itself; ending it sooner is the owner's decision.");
  // An x402 payment for the same request is in the way (src/x402-unfinished.js). Asking for its answer again signs nothing new.
  const earlier = refusals.length === 1 && rules[0] === "duplicate_request" ? refusals[0].earlier : null;
  if (earlier?.collect) return agent("collect", null, "This request already has a signed payment. Do not pay for it again. The same command with --collect asks for its answer with that payment and signs nothing new.");
  if (earlier) return agent("check_outcome", [...HISTORY, "--json"], `${earlier.same_request === null ? "There is an earlier payment at this same link, and the kit cannot tell whether it was for this same request. Do not pay before the owner decides." : "This request already has a payment. Do not pay for it again."} ${onlyLooks(HISTORY)} Tell the owner what it shows; the owner decides.`);
  if (rules.every((r) => RUN_AGAIN.has(r))) return look ?? agent("run_again_later", null, "This run did not sign what was asked for. The same command may be run again later. If an earlier run of it ended without a known result, look at that first.");
  return owner("read_refusal", "Tell the owner what was refused and why (`refused`), then stop. Do not look for another way to do it.");
}

/** In place of a look: this agent's ledger cannot be read, and nothing else here can show what happened. `lead` says why it matters. */
const ledgerGone = (lead) => agent("tell_owner", null, `${lead} ${LEDGER_GONE}`);

/** The one next step after an unknown outcome: look, never send again. `gone`: the look that belongs here needs a ledger that cannot be read. */
function afterUnknown(command, args, gone) {
  if (args) return agent("check_outcome", [...args, "--json"], `The outcome is not known. ${command?.look ?? `Do not send it again. ${onlyLooks(args)}`}`);
  if (gone) return ledgerGone("The outcome is not known. Do not send it again.");
  if (command?.saved) return agent("tell_owner", null, `The outcome is not known: Sato Hub may have taken the signed request. No command here can tell, because \`${command.saved.join(" ")}\` reads only what is saved on this computer. Tell the owner, and do not send it again before the owner decides.`);
  return agent("tell_owner", null, "The outcome is not known. Do not send it again. Tell the owner what `sato_agent.error` says.");
}

/** Where to look (`at`) when an earlier run with the same one-time code may have gone through. `lead` says why; it ends with what not to do. */
function afterUsedCode(args, at, lead) {
  const only = args ? "" : " It shows only what was saved on this computer, so the request may have arrived even if it shows nothing new.";
  if (!at) return ledgerGone(lead);
  return agent("check_outcome", [...at, "--json"], `${lead} ${onlyLooks(at)}${only} Tell the owner what it shows; the owner decides.`);
}

/** `coded`: this run was given a one-time code. `verify`: the check this run named itself, when it did. `unread`: no ledger can be read now. */
function nextStep({ shape, command, dryRun, fields, verify, coded, unread }) {
  const spends = command?.kind === "spend" && !dryRun;
  const signed = shape.signed ?? null;
  const known = verify ?? signed?.verify ?? command?.verify ?? null;
  const args = lookAt(known, command, unread);
  const at = lookAt(known ?? command?.saved ?? HISTORY, command, unread); // null: it needs the ledger, and there is none to read
  if (shape.result === "usage_error") return agent("fix_command", ["help", "--json"], "Nothing ran. Read how the command is written, then correct it. If a dry run was meant, do not run it without --dry-run unless the owner says yes.");
  if (shape.code === "file_damaged" && command?.kind !== "recovery") return owner("decide_repair", "A file in this agent's folder is damaged. Show the owner the sentence in `sato_agent.error` and stop. What happens next is the owner's decision.");
  if (signed?.open) return allowanceOpen("sato_agent.error");
  if (shape.result === "needs_approval") {
    if (fields.needs_approval?.signer) return owner("approve_or_decline", "The request is waiting in the signer named in `needs_approval`, and the kit sent nothing. Do not run the command again: that asks a second time. The owner approves or declines it there.");
    return owner("approve_or_decline", "Show the owner what is asked (`needs_approval`). The one-time code is not in JSON output: the same command without --json prints the request and the code. Only the owner's own yes in chat counts.");
  }
  if (shape.code === "approval_may_be_used") return afterUsedCode(args, at, "This code may already have been used: an earlier run of this command may have gone through. Do not ask the owner for a new code yet.");
  if (shape.result === "unknown") return afterUnknown(command, args, !at);
  if (signed && !at) return ledgerGone("A step before it was signed.");
  if (signed) return agent("check_outcome", [...(args ?? HISTORY), "--json"], `A step before it was signed. ${onlyLooks(args ?? HISTORY)} Tell the owner what it shows before anything is run again.`);
  if (shape.result === "refused") return afterRefusal(fields.refused ?? [], spends && coded ? afterUsedCode(args, at, "This run did not sign what was asked for, but an earlier run with the same code may have.") : null);
  if (shape.code === "approval_too_early") return owner("wait_for_owner", "The code is too new, and this run spent nothing. Wait until 10 s after it was asked for. Then, once the owner has said yes in this chat, the same command with the same code works. Do not ask for a new code.");
  if (shape.code === "approval_not_accepted") return owner("approve_or_decline", "The approval code was not accepted and this run spent nothing. The owner has to be asked again.");
  if (command?.kind === "recovery" || command?.kind === "owner") return owner("read_message", "Show the owner the sentence on stderr. The owner decides what happens next.");
  if (shape.code === "insufficient_funds") return owner("add_funds", "The wallet may be short of funds. `sato_agent.error` names the deposit address.");
  if (spends && !at) return ledgerGone("It did not finish. Do not run it again.");
  if (spends) return agent("check_outcome", [...at, "--json"], `It did not finish. ${command.look ?? "Look at what was recorded before anything else."}`);
  if (["timeout", "unreachable", ...NO_ANSWER].includes(shape.code)) return agent("run_again_later", null, "This command spends nothing. It may be run again later.");
  return agent("tell_owner", null, "Tell the owner what `sato_agent.error` says.");
}

/** `text` without any of `keys` (each as typed, less its 0x), whole or cut short after KEY_START characters, in any letter case. */
function withoutTyped(text, keys) {
  let t = String(text);
  for (const key of keys) {
    const start = new RegExp(`(?:0x)?${key.slice(0, KEY_START).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "gi");
    let from = 0;
    let kept = "";
    for (let m = start.exec(t); m; m = start.exec(t)) {
      let end = start.lastIndex;
      for (let i = KEY_START; i < key.length && t[end]?.toLowerCase() === key[i].toLowerCase(); i++) end++;
      kept += `${t.slice(from, m.index)}[left out]`;
      from = start.lastIndex = end;
    }
    t = kept + t.slice(from);
  }
  return t;
}

/** Every string in a plain value through `f`; a field named like a key keeps its name and loses its value. */
function mapStrings(value, f, name = "") {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return KEY_FIELD.test(name) ? "[not in JSON output]" : f(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, f, name));
  if (value && typeof value === "object") {
    if (typeof value.toJSON === "function") return mapStrings(value.toJSON(), f, name);
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, f, k)]));
  }
  return value;
}

/**
 * The machine mode of one run. `write` puts the finished text on standard output. `scrub` takes the owner's shipping address out of an
 * error's text. `secrets` are the one-time code this run was given. `words` are the command as typed, `typed` every argument: one that
 * looks like a private key is left out of the document and, through `clean`, of stderr.
 */
export function machineMode({ words = [], version, write, dryRun: asked = false, restore = false, secrets = [], typed = [], practice = false }) {
  const command = findCommand(words, { restore });
  const dryRun = isDryRun(command, asked);
  const codes = new Set();
  const hide = (code) => {
    if (typeof code === "string" && code.trim().length >= 4) codes.add(code.trim());
  };
  secrets.forEach(hide);
  const coded = codes.size > 0; // before the run asks for a code of its own
  const typedKeys = typed.flatMap((a) => String(a).match(KEY_LIKE) ?? []).map((k) => k.replace(/^0x/i, ""));
  let fields = {};
  let note = {};
  let written = false;

  /** Without any approval code this run knows (the one it was given, the one it just asked for). */
  const withoutCodes = (text) => {
    let t = String(text);
    for (const c of codes) t = t.replace(new RegExp(`(?<![0-9A-Za-z])${c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![0-9A-Za-z])`, "gi"), "[approval code]");
    return t;
  };

  /** What may leave this run, on either output: no RPC address of the owner's, no approval code, and nothing key-shaped that was typed. */
  const clean = (text) => withoutTyped(withoutCodes(hideRpc(text)), typedKeys);

  function document(shape, { scrub = (t) => t } = {}) {
    const allowed = command?.kind === "recovery" ? RECOVERY_FIELDS[command.name] : null;
    const own = allowed ? Object.fromEntries(Object.entries(fields).filter(([k]) => allowed.includes(k))) : fields;
    const failed = shape.result !== "ok";
    const secret = command?.kind === "recovery" && shape.exit === 1; // the sentence can name a folder or what was pasted
    const message = secret ? "It stopped before it finished. The sentence for the owner is on stderr." : String(shape.message ?? "");
    let next = failed ? (note.next ?? nextStep({ shape, command, dryRun, fields, verify: note.verify, coded, unread: note.unread })) : (note.next ?? null);
    // A swap or a bridge that went through and whose approval could not be set back to 0: the owner hears it with the result.
    if (!failed && own.allowance === "left_open") {
      const open = allowanceOpen("warnings");
      next = next ? { ...next, message: `${next.message} ${open.message}` } : open;
    }
    // An order id has the shape of a key. `bridge status` answers with one only when it is this bot's own order.
    const field = command?.name === "bridge status" && !failed ? (text) => withoutCodes(hideRpc(text)) : clean;
    // A command typed wrong also answers at the top, in the shape a caller can read without knowing this kit's document. A command that
    // words its own `error` there (the Sato Hub data commands) keeps it.
    const typedWrong = shape.result === "usage_error" && !Object.hasOwn(own, "error") ? { ok: false, error: { code: shape.usageCode ?? "usage", message: clean(scrub(message)), hint: USAGE_HINT } } : {};
    const doc = {
      ...mapStrings(own, (s) => field(scrub(s))),
      ...typedWrong,
      // Set from what the run is, after the command's own fields, so no command can leave it out or say otherwise.
      ...(practice ? { practice: true } : {}),
      sato_agent: {
        schema: SCHEMA,
        version,
        command: command?.name ?? null,
        ok: !failed,
        result: shape.result,
        exit_code: shape.exit,
        error: failed ? { code: shape.code, message: clean(scrub(message)) } : null,
        next: next ? mapStrings(next, clean) : null,
      },
    };
    return JSON.stringify(doc, null, 2);
  }

  const emit = (shape, options) => {
    if (written) return;
    let text;
    try {
      text = document(shape, options);
    } catch {
      // A field that cannot be written as JSON never costs the caller the result itself.
      fields = {};
      text = document(shape);
    }
    written = true; // set before writing: there is never a second document
    write(`${text}\n`);
  };

  return {
    command,
    hide,
    clean,
    /**
     * The command's own fields. `note` = { next } after a success; { code, message, verify } when it ends with an exit code other than 0;
     * { unconfirmed: true, code, message, next } when it returned but a step it sent was not confirmed: `unknown`, never `ok`.
     */
    set(obj, more = {}) {
      const plain = obj && typeof obj === "object" && !Array.isArray(obj) ? obj : { data: obj ?? null };
      fields = { ...fields, ...plain };
      note = { ...note, ...more };
    },
    /** The command returned: `exit` is the code the process will end with. */
    finish(exit = 0) {
      if (exit === 0 && note.unconfirmed) return emit({ result: "unknown", exit: 0, code: note.code, message: note.message });
      if (exit === 0) return emit({ result: "ok", exit: 0 });
      const result = { 2: "usage_error", 3: "refused", 4: "unknown", 5: "needs_approval" }[exit] ?? "error";
      emit({ result, exit, code: note.code ?? result, message: note.message ?? EXIT_CODES[exit] ?? "" });
    },
    /** The command threw. `text`: the sentence the CLI prints on stderr. `unsettled`, `unread`: as in textOf (src/errors.js). */
    fail(err, { text, code, extra = {}, scrub, unsettled = null, unread = false } = {}) {
      fields = { ...fields, ...extra };
      const shape = errorShape(err, text);
      if (code) shape.code = code;
      // A read has no outcome to lose; a spend that left something open is never told as a plain failure.
      if (shape.result === "unknown" && shape.exit === 1 && shape.code !== "approval_may_be_used" && (command?.kind === "read" || dryRun)) shape.result = "error";
      if (shape.exit === 1 && unsettled) Object.assign(shape, { result: "unknown", message: `${shape.message}\n${unsettled}` });
      note = { verify: note.verify, unread };
      emit(shape, { scrub });
    },
    /** The process is ending. If nothing was written, say so; returns the exit code to end with. */
    atExit(exit) {
      if (written) return exit;
      const code = exit || 1;
      emit({ result: "unknown", exit: code, code: "no_result", message: "The command ended without a result." });
      return code;
    },
  };
}

/** What `help --json` answers: every command, and what the words and exit codes mean. */
export const helpDocument = (text) => ({
  commands: COMMANDS.map(({ name, kind, exits, summary }) => ({ command: name, kind, json: true, exit_codes: exits, summary })),
  exit_codes: EXIT_CODES,
  text,
});
