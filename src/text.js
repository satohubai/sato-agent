// Text that came from somewhere else (a server, the chain, the registry, an
// error that echoes server input) is shown and stored as plain, short text.

/** One line: control characters, zero-width and bidi marks, and line/paragraph separators all become a space. */
export function clean(value, max = 200) {
  const s = String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** `clean`, but null/undefined stay null (for optional fields). */
export const cleanOrNull = (value, max = 200) => (value === null || value === undefined ? null : clean(value, max));

/** Every string inside a plain JSON value, cleaned (for --json output built from outside data). */
export function cleanStrings(value) {
  if (typeof value === "string") return clean(value, 2000);
  if (Array.isArray(value)) return value.map(cleanStrings);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanStrings(v)]));
  return value;
}

/**
 * A response body for the terminal: keeps its lines and tabs, drops every other
 * control or format character (so no terminal escape sequence or bidi trick
 * survives). It is still untrusted content, framed as such by the caller.
 */
export function cleanBody(value) {
  return String(value).replace(/\r\n?/g, "\n").replace(/(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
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
  return `The ${clean(a.symbol, 20)} approval made for this ${a.kind} is still open, because the ${what} may still land and use it${left}. ${reset}; once that lands, ${what === "order" ? "an order" : "a swap"} still waiting can no longer go through.`;
}

/** For one that stopped at the approval itself, whose outcome is not known. */
export function approvalMayLand(a) {
  const { left, reset } = openApproval(a, "could");
  return `This was the ${clean(a.symbol, 20)} approval for the ${a.kind}, not the ${a.kind === "bridge" ? "order" : "swap"} itself, which was not signed. The approval may still land, and would then stay open${left}. ${reset}.`;
}

/** How the owner updates the kit: the README's install line, for a given version tag. */
export const kitUpdateCommand = (version) => `npm install --ignore-scripts --prefix ~/.sato-agent-cli github:satohubai/sato-agent#v${version}`;

/**
 * The one line shown when a verified Sato Hub answer says a newer kit is needed (src/kit-update.js). `notice` is what
 * readKitUpdate returned. Information only: it changes no check, limit or approval, and the kit never updates itself.
 */
export function kitUpdateLine(notice) {
  if (!notice) return null;
  let reason = clean(notice.reason, 240);
  if (reason && !/[.!?…]$/.test(reason)) reason += ".";
  return `A newer Sato Agent kit is available (you run ${notice.installed}, this route needs ${notice.min_version} or later). Sato Hub says: ${reason} Update: ${kitUpdateCommand(notice.min_version)}${notice.url ? ` (details: ${notice.url})` : ""}. Nothing about this swap's checks changes; tell the owner, the kit does not update itself.`;
}

/**
 * Sato Hub's launch pause (v0.5.3): while it is on, a swap or bridge request is answered with `withheld: { rule: "P0", reason }`,
 * no venue and no transaction. Returns the plain sentence to show the owner (the server's reason, cleaned and cut, then what that
 * means for the bot), or null when the answer is not the pause. `action` is "swap" or "bridge".
 */
export function satoPausedMessage(body, action = "swap") {
  if (!body || typeof body !== "object" || body.withheld?.rule !== "P0") return null;
  let reason = typeof body.withheld.reason === "string" ? clean(body.withheld.reason, 200) : "";
  if (reason && !/[.!?…]$/.test(reason)) reason += ".";
  // The reason is the server's own text, read before its signature is checked (nothing is signed either way): say whose words it is.
  return `${reason ? `Sato Hub says: ${reason} ` : "Sato Hub has paused swaps and bridges for now. "}Nothing was built or signed. Try again later; do not ${action === "bridge" ? "bridge" : "swap"} another way.`;
}
