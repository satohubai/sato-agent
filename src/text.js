// Text that came from somewhere else (a server, the chain, the registry, an
// error that echoes server input) is shown and stored as plain, short text.

/** One line: control characters, zero-width and bidi marks, and line/paragraph separators all become a space. */
export function clean(value, max = 200) {
  const s = String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** `clean`, but null/undefined stay null (for optional fields). */
export const cleanOrNull = (value, max = 200) => (value === null || value === undefined ? null : clean(value, max));

/**
 * One argument as sh, bash and zsh read it back, on one line: bare when nothing in it is special to them, else in single quotes. With a
 * character that `clean` takes out (a line break, a bidi mark) it is written `$'...'`, that character byte by byte.
 */
export function shellWord(value) {
  const s = String(value);
  if (/^[A-Za-z0-9_:,./@+-]+$/.test(s)) return s;
  if (!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s)) return `'${s.replace(/'/g, "'\\''")}'`;
  const bytes = (c) => [...Buffer.from(c, "utf8")].map((b) => `\\${b.toString(8).padStart(3, "0")}`).join("");
  return `$'${s.replace(/[\\']/g, "\\$&").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, bytes)}'`;
}

/** Every string inside a plain JSON value, cleaned (for --json output built from outside data). */
export function cleanStrings(value) {
  if (typeof value === "string") return clean(value, 2000);
  if (Array.isArray(value)) return value.map(cleanStrings);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanStrings(v)]));
  return value;
}

/** Places in other people's text, or in what was typed, that name a `sato-agent` command: each with the words around it. */
const notOurs = new Set();
const MOST_NOTED = 500; // past this, a command takes the flag like any other

/**
 * Notes such text, so a practice run leaves the command in it as it was written (src/practice/suggest.js). Returns it unchanged.
 * Only with a word of theirs before the command: a command with nothing around it reads the same as one of this kit's own.
 */
export function asWritten(value) {
  for (const line of String(value).split(/[\r\n]+/)) {
    for (let i = line.indexOf("sato-agent "); i !== -1 && notOurs.size < MOST_NOTED; i = line.indexOf("sato-agent ", i + 1)) {
      const before = line.slice(Math.max(0, i - 12), i);
      const command = line.slice(i, i + 32);
      if (/[A-Za-z0-9]{2}/.test(before) && /^sato-agent [a-z]/.test(command)) notOurs.add(before + command);
    }
  }
  return value;
}

/** `asWritten` for every string in another server's answer, as it came and as `clean` will show it. */
export function answerAsWritten(value) {
  if (typeof value === "string") {
    asWritten(value);
    asWritten(clean(value, value.length));
  } else if (value && typeof value === "object") for (const v of Object.values(value)) answerAsWritten(v);
}

/** What `asWritten` noted. */
export const writtenByOthers = () => notOurs;

/**
 * A response body for the terminal: keeps its lines and tabs, drops every other
 * control or format character (so no terminal escape sequence or bidi trick
 * survives). It is still untrusted content, framed as such by the caller.
 */
export function cleanBody(value) {
  return asWritten(String(value).replace(/\r\n?/g, "\n").replace(/(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ""));
}

/**
 * An open token approval, in the owner's words: who may spend how much of which token. `verb` is "may" or "could". `reset`: how to put
 * it back to 0. No command of this kit does that, so it is the owner's transaction. A detail an old ledger row lacks is left out.
 * a: { kind: "swap" | "bridge", spender, token, symbol, amount }.
 */
export function openApproval(a, verb = "may") {
  const full = [a.spender, a.token, a.symbol, a.amount].every((v) => typeof v === "string" && v);
  const who = `${a.kind === "bridge" ? "deBridge's DlnSource" : "the KyberSwap router"} (${clean(a.spender ?? "", 42)})`;
  return {
    left: full ? `: ${who} ${verb} spend up to ${clean(a.amount, 100)} ${clean(a.symbol, 20)} (token contract ${clean(a.token, 42)})` : "",
    reset: `No command of this kit resets an approval. The owner can, with a transaction from this wallet that calls approve(${full ? clean(a.spender, 42) : "the spender"}, 0) on ${full ? "that token contract" : "the token's contract"}`,
  };
}

/** For a swap or bridge that is held after its approval went through: the approval is left for it on purpose. */
export function approvalLeftOpen(a) {
  const what = a.kind === "bridge" ? "order" : "swap";
  const { left, reset } = openApproval(a);
  return `The ${clean(a.symbol, 20)} approval made for this ${a.kind} may still be open, because the ${what} may still land and use it${left}. ${reset}; once that lands, ${what === "order" ? "an order" : "a swap"} still waiting can no longer go through. If the owner resets it outside this kit, \`sato-agent reconcile\` may not be able to prove that the ${what} can never land, so the ${a.kind} can count toward the limit for the full 24 hours.`;
}

/** How the note below starts; it is also how a reason that already has one is told apart from the note. */
const OPEN_NOTE = "; its token approval may still be open";

/**
 * For the ledger row of a swap or bridge that failed: its token approval, when one was signed for it and not seen set back to 0. "May":
 * nothing read it for this. Empty when there is nothing to say. The caller leaves out a row whose approval itself is what failed.
 */
export function openApprovalNote({ kind, approve_tx, allowance, allowance_spender, to, token_in, asset_in, amount_in }) {
  if ((kind !== "swap" && kind !== "bridge") || !approve_tx || allowance === "reset" || allowance === "none_left") return "";
  const { left, reset } = openApproval({ kind, spender: allowance_spender ?? to, token: token_in, symbol: asset_in, amount: amount_in });
  return `${OPEN_NOTE}${left}. ${reset}.`;
}

/**
 * For a transaction that sets an approval back to 0 and was not seen in a block, when nothing is left of the approval: the owner's
 * warning. Empty when no such transaction can be waiting: it was never sent, or another one took its place.
 */
export function unseenResetNote(err, { symbol, spender, chain, explorerOf }) {
  const { tx, sent, replaced_by } = err.details ?? {};
  if (sent === false || replaced_by) return "";
  return `nothing is left of the approval of ${symbol} to ${spender}, but the transaction that sets it to 0 has not been seen in a block${tx ? ` (${explorerOf(tx)})` : ""}. It moves no money; until it lands or is dropped, the next transaction from this wallet on ${chain} may have to wait for it.`;
}

/** A ledger row's reason without that note (`reconcile` writes the two together). */
export const withoutApprovalNote = (reason) => String(reason).split(OPEN_NOTE)[0];

/**
 * What the ledger says about an approval that was left for a held swap or bridge, once that one is settled as `status`: the fields to
 * write with it. Nobody reads the allowance at that point, so no value here says that it is zero. Nothing for any other row: one whose
 * reset did not work (`allowance_error`) keeps what was seen then.
 */
export function settledAllowance({ kind, allowance, allowance_reason, allowance_error }, status) {
  if (allowance !== "left_open" || !allowance_reason || allowance_error) return {};
  const what = kind === "bridge" ? "order" : "swap";
  if (status === "failed") return { allowance: "left_open", allowance_reason: `the ${what} moved no money, so it did not use the approval; the approval has not been read since` };
  return { allowance: "not_checked", allowance_reason: `the ${what} went through after its approval was left for it; the approval has not been read since, so a part that the ${what} did not use may still be open; allowance_left_units is from before that` };
}

/** For one that stopped at the approval itself, whose outcome is not known. */
export function approvalMayLand(a) {
  const { left, reset } = openApproval(a, "could");
  return `This was the ${clean(a.symbol, 20)} approval for the ${a.kind}, not the ${a.kind === "bridge" ? "order" : "swap"} itself, which was not signed. The approval may still land, and would then stay open${left}. ${reset}.`;
}

/** The same two for a transaction that was signed and never sent, because the kit was stopped in between: nothing of it can land. */
export function approvalLeftUnsent(a) {
  const what = a.kind === "bridge" ? "order" : "swap";
  const { left, reset } = openApproval(a);
  return `The ${clean(a.symbol, 20)} approval made for this ${a.kind} is still open${left}. The ${what} was signed and not sent, so it did not use the approval. ${reset}. If the owner resets it outside this kit, \`sato-agent reconcile\` may not be able to prove that the ${what} can never land, so the ${a.kind} can count toward the limit for the full 24 hours.`;
}
export const approvalUnsent = (a) =>
  `This was the ${clean(a.symbol, 20)} approval for the ${a.kind}, not the ${a.kind === "bridge" ? "order" : "swap"} itself, which was not signed. The approval was signed and not sent, so it opened no allowance.`;

/** How the owner updates the kit: the npm install line for a given version. */
export const kitUpdateCommand = (version) => `npm install --ignore-scripts --prefix ~/.sato-agent-cli sato-agent@${version}`;
/** The same version from GitHub, for a computer that installs from there. */
export const kitUpdateSource = (version) => `github:satohubai/sato-agent#v${version}`;

/** The longest that line may be: what every place that prints it cuts it at. */
export const KIT_UPDATE_LINE_MAX = 1000;

/**
 * The one line shown when a verified Sato Hub answer says a newer kit is needed (src/kit-update.js). `notice` is what
 * readKitUpdate returned. Information only: it changes no check, limit or approval, and the kit never updates itself.
 *
 * It starts with what to do and the command. The same line is shown with a swap that goes ahead, so it says when to send the swap
 * again: one that went through must not be sent twice. Whoever prints the line cuts it at KIT_UPDATE_LINE_MAX characters, so the
 * room is taken from the link and then from Sato Hub's reason, never from the command.
 */
export function kitUpdateLine(notice) {
  if (!notice) return null;
  const start = `Please update Sato Agent to the latest version: \`${kitUpdateCommand(notice.min_version)}\`. If this swap did not go through, send it again after the update.`;
  const about = ` You have ${notice.installed}; the update is ${notice.min_version}. Tell the owner: the kit does not update itself. To install from GitHub instead, end the command in ${kitUpdateSource(notice.min_version)}.`;
  const link = notice.url && notice.url.length <= 200 ? ` Details: ${notice.url}` : "";
  const says = " Sato Hub says: ";
  const room = KIT_UPDATE_LINE_MAX - start.length - about.length - says.length - link.length - 2; // "…" or "." after the reason
  let reason = room > 0 ? clean(notice.reason, Math.min(240, room)) : "";
  if (reason && !/[.!?…]$/.test(reason)) reason += ".";
  return `${start}${about}${reason ? `${says}${reason}` : ""}${link}`;
}

/**
 * Sato Hub's launch pause (v0.5.3): while it is on, a request for a swap, a bridge or a perp opening is answered with
 * `withheld: { rule: "P0", reason }`, no venue and no transaction. Returns the plain sentence to show the owner (that new trades are
 * paused, the server's reason, cleaned and cut, then what still works), or null when the answer is not the pause.
 */
export function satoPausedMessage(body) {
  if (!body || typeof body !== "object" || body.withheld?.rule !== "P0") return null;
  let reason = typeof body.withheld.reason === "string" ? clean(body.withheld.reason, 200) : "";
  if (reason && !/[.!?…]$/.test(reason)) reason += ".";
  // The reason is the server's own text, read before its signature is checked (nothing is signed either way): say whose words it is.
  return `Sato Hub has paused new trades for now. ${reason ? `Sato Hub says: ${reason} ` : ""}Nothing was built or signed. Closing perp positions, sends and x402 payments still work.`;
}
