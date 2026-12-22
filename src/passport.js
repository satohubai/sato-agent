// The Sato Passport link in an agent's ERC-8004 registration file.
//
// A Sato Passport id looks like sato:agt:<12 characters>. When the owner gives the kit one (`register --passport <id>`), the
// registration file gets one more entry in its `services` list that points at the passport's page on satohub.ai:
//
//   { "name": "SatoPassport", "endpoint": "https://satohub.ai/passport/<the 12 characters>", "version": "1" }
//
// What that entry is: the agent's OWN declaration, written into its own registration file, that links this ERC-8004
// registration to a Sato Passport. The kit does not look the passport up and does not check it against Sato Hub (no network
// call is made here or at register time), and the entry says nothing about the agent being verified, safe or trusted.
//
// The id is saved in settings.json (mode 600, beside the policy) the first time it is given, so a later `register --resume` of that
// agent writes the same entry without being told again. `--passport none` drops it. It never goes to another agent, and when the ledger
// does not show whose it is the owner says so first (`resolveForRegister`).
//
// The shape follows the ERC-8004 registration file: a services entry is { name, endpoint, version } and "the number and type of
// endpoints are fully customizable"; `version` is a SHOULD. The URL base is a constant on purpose: the registration file is
// stored onchain, so the link in it must be the canonical one and never follow an environment variable.

import { Refused } from "./errors.js";
import { PASSPORT_UNDECIDED } from "./facts.js";
import { clean, shellWord } from "./text.js";
import { loadSettings, patchSettings } from "./settings.js";
import { record } from "./ledger.js";

/** Sato Passport ids: `sato:agt:` and 12 characters from an alphabet with no look-alikes (no i, l, o, 0, 1). */
export const PASSPORT_ID_RE = /^sato:agt:[abcdefghjkmnpqrstuvwxyz23456789]{12}$/;

/** The canonical, stable page of a passport; the 12 characters follow it. */
export const PASSPORT_URL_BASE = "https://satohub.ai/passport/";

/** The `name` of the services entry. Compared case-insensitively when an entry of the same name is already there. */
export const PASSPORT_SERVICE_NAME = "SatoPassport";

/** The `version` of the services entry: version 1 of the passport link (the `sato:agt:` id and the /passport/<12> page). */
export const PASSPORT_SERVICE_VERSION = "1";

/** The rule of the refusal that asks the owner whether an agent's file links to the saved passport. */
export { PASSPORT_UNDECIDED };

/**
 * A passport id as written (surrounding spaces ignored), or a plain Error naming the flag. The id is never changed to fit:
 * an upper-case or shortened id is refused, not guessed.
 */
export function parsePassportId(raw) {
  const v = typeof raw === "string" ? raw.trim() : "";
  if (!PASSPORT_ID_RE.test(v)) {
    throw new Error(`--passport must be a Sato Passport id like sato:agt:exmpexmpexmp (sato:agt: and 12 lower-case characters), or none (got "${clean(typeof raw === "string" ? raw : String(raw), 40)}")`);
  }
  return v;
}

/** The page of a passport: https://satohub.ai/passport/<12 characters>. */
export const passportUrl = (id) => PASSPORT_URL_BASE + parsePassportId(id).slice("sato:agt:".length);

/** The services entry for a passport id. */
export const passportService = (id) => ({ name: PASSPORT_SERVICE_NAME, endpoint: passportUrl(id), version: PASSPORT_SERVICE_VERSION });

/**
 * `services` with the passport entry added as the last one. An entry the caller already gave with the same name (any case)
 * is replaced, so there is never a duplicate. With no passport (undefined, null) the list is returned as it is. An invalid id
 * throws before anything is built.
 */
export function withPassportService(services, passport) {
  if (passport === undefined || passport === null) return services;
  const entry = passportService(passport);
  return [...services.filter((s) => String(s?.name ?? "").trim().toLowerCase() !== PASSPORT_SERVICE_NAME.toLowerCase()), entry];
}

// ---------------------------------------------------------------- the saved passport (settings.json)

/** The saved passport id, or null. A hand-edited value that is not a passport id reads as none. */
export function savedPassport() {
  const v = loadSettings()?.passport;
  return typeof v === "string" && PASSPORT_ID_RE.test(v) ? v : null;
}

/**
 * What `register` should use. `input` is what the caller gave: undefined = nothing (use the saved one), null or "none"/"off"/"clear"
 * = no passport from now on, an id = that passport. Validated, nothing written. Returns { passport, explicit }.
 */
export function resolvePassport(input) {
  if (input === undefined) return { passport: savedPassport(), explicit: false };
  if (input === null || (typeof input === "string" && /^(none|off|clear)$/i.test(input.trim()))) return { passport: null, explicit: true };
  return { passport: parsePassportId(input), explicit: true };
}

/**
 * What one `register` call writes, by what is known about the agent (`standing`: `agentStanding`, src/base.js, has the rules). The saved
 * passport belongs to one agent, the wallet's first one on the chain.
 *   first    that agent: as `resolvePassport`. An id given is saved, `none` drops the saved one.
 *   another  known to be another agent: never the saved passport, only an id given on this very command, for that one file. Nothing saved
 *            is replaced or dropped.
 *   unknown  the ledger does not say. With a saved passport and nothing given, the owner has to say (`undecided`): the caller stops before
 *            anything is signed. What is given counts for that one file, and a saved passport stays saved. With nothing saved there is
 *            nothing to mix up: an id given is saved, unless the ledger lists other agents, which could then take it.
 * Returns
 *   passport     the id the registration file carries, or null
 *   save         true when this call should write `passport` into settings.json (never for another agent)
 *   skippedSaved the saved id that is left out because this is another agent, else null (the caller says so, before it signs)
 *   undecided    the saved id the owner has to decide about, else null
 *   another      true when this is known to be another agent
 */
export function resolveForRegister(input, standing = { kind: "first" }) {
  const r = resolvePassport(input);
  const saved = savedPassport();
  const none = { passport: r.passport, save: false, skippedSaved: null, undecided: null, another: false };
  if (standing.kind === "another") return input === undefined ? { ...none, passport: null, skippedSaved: saved, another: true } : { ...none, another: true };
  if (standing.kind === "unknown") {
    if (input === undefined) return { ...none, passport: null, undecided: saved };
    return { ...none, save: saved === null && r.passport !== null && !standing.others };
  }
  return { ...none, save: r.explicit };
}

/** Why the kit takes an agent for another one than the saved passport's, in words that are true for that reason. */
const WHY_ANOTHER = {
  again: () => "--again says that this is another agent from the same wallet",
  marked: ({ id }) => `this computer's ledger has agent ${id} marked as another agent from the same wallet`,
  later: ({ id, first }) => `this computer's ledger lists agent ${first} before agent ${id}, so this is another agent from the same wallet`,
};

/** The one line for a saved passport that is left out because this is another agent. Said before anything is signed. */
export const skippedPassportNote = (saved, standing) =>
  `The saved Sato Passport link (${saved}) is not added to this registration file: ${WHY_ANOTHER[standing.why](standing)}, and a passport belongs to one agent. Add --passport <this agent's own id> to give it one.`;

/**
 * What the owner should know about the passport before anything is signed: one line each, or none. `pp`: what `resolveForRegister`
 * answered; `given`: whether --passport was on the command; `last`: the passport in the last file this computer wrote for this agent.
 */
export function passportNotes(pp, standing, { given = false, last = null } = {}) {
  const lines = [];
  const saved = savedPassport();
  if (pp.skippedSaved) lines.push(skippedPassportNote(pp.skippedSaved, standing));
  if (standing.kind === "unknown" && given && saved && pp.passport !== saved) {
    lines.push(`The saved Sato Passport link (${saved}) is not added to this registration file. It stays saved on this computer, because the ledger does not show whether it is agent ${standing.id}'s.`);
  }
  if (!given && last && last !== pp.passport) lines.push(`The last registration file this computer wrote for agent ${standing.id} links to Sato Passport ${last}, and this one does not. Add --passport ${last} to keep that link.`);
  return lines;
}

/**
 * The refusal for a --resume of an agent of which the ledger does not show whether the saved passport is its own. `standing.linkedTo`: the
 * agent whose file, written on this computer, links to it. `command(passport)`: the arguments of the same command with --passport. The
 * two commands are in the message (one line each, as a shell takes them) and in the refusal's `choices`.
 */
export function undecidedPassport(saved, standing, command) {
  const choice = (passport) => {
    const args = command(passport);
    return { passport, args, command: ["sato-agent", ...args].map(shellWord).join(" ") };
  };
  const choices = { include: choice(saved), leave_out: choice("none") };
  const other = standing.linkedTo ? ` The last file written here with that link is agent ${standing.linkedTo}'s.` : "";
  const message = `The saved Sato Passport (${saved}) belongs to one agent, and this computer's ledger does not show whether that is agent ${standing.id}.${other} --resume writes the whole registration file again, so the owner has to say whether it links to that passport. Nothing was signed, sent or saved.`;
  const err = new Refused([{ rule: PASSPORT_UNDECIDED, limit: null, observed: standing.id, message, choices }]);
  err.message += `\nTo include it: ${choices.include.command}\nTo leave it out: ${choices.leave_out.command}`;
  return err;
}

/**
 * The lines `register` prints under its result about the passport: the link, when the file carries one (it says what the entry is, the
 * agent's own declaration, and nothing more), and what a later --resume does with it. `keeps`: a plain --resume of this agent adds it again.
 */
export function passportResultLines(r, { keeps = false } = {}) {
  if (!r.passport) return [];
  const later = keeps ? "saved here so --resume keeps it" : r.passport === savedPassport() ? "for this registration file only: a later --resume of this agent does not add it by itself" : "for this registration file only, not saved";
  return [`Registration file links to Sato Passport ${r.passport}: ${r.passport_url} (this agent's own declaration, not checked by the kit; ${later}).`];
}

/**
 * Save the passport id (or drop it with null) in settings.json. A change is logged in the ledger (kind "settings"; a passport id is
 * public). Returns true when something changed.
 */
export function savePassport(passport) {
  const was = savedPassport();
  if ((passport ?? null) === was) return false;
  if (passport === null) {
    patchSettings(({ passport: _p, passport_set_at: _t, ...rest }) => rest);
    record({ kind: "settings", status: "passport_cleared", from: was, to: null });
    return true;
  }
  patchSettings((s) => ({ ...s, passport, passport_set_at: new Date().toISOString() }));
  record({ kind: "settings", status: "passport_set", from: was, to: passport });
  return true;
}
