// `research`: what was typed, looked at before anything is sent. Key material in any of its usual forms is refused, in every argument and
// every option, and is never repeated. A name that only happens to have such a form is refused as well: research can do without it.

/**
 * 64 hex characters in a row, alone or inside something longer; or a long run of base58, or padded base64 of 32 or 64 bytes. Two forms
 * are not told apart here: a 32-byte key in base58, which is written exactly like a mint, and base64 without its "=" padding, which can
 * be part of a link. `noWordOver` keeps the second out of names.
 */
const KEY_RUN = /[0-9a-f]{64}/i;
const LONG_BASE58 = /[1-9A-HJ-NP-Za-km-z]{51}/;
const BASE64_KEY = /[A-Za-z0-9+/_-]{43}=(?![A-Za-z0-9])|[A-Za-z0-9+/_-]{86}==/;
/** Twelve or more words or numbers in a row: a recovery phrase, or a key as a list of its bytes. */
const PARTS = 12;
const LINKED_PARTS = new RegExp(`[\\p{L}\\p{N}]+(?:[\\s,_+-]+[\\p{L}\\p{N}]+){${PARTS - 1}}`, "u");
const ANY_PARTS = new RegExp(`[\\p{L}\\p{N}]+(?:[^\\p{L}\\p{N}]+[\\p{L}\\p{N}]+){${PARTS - 1}}`, "u");
/**
 * A link has parts of its own ("/", ".", "&"), and a few of Sato Hub's slugs have 12 or more ("...-an-erc-8004-id-or-settle-x402"). Across
 * those only plain words of 3 to 8 letters count (numbered or not), which is what a recovery phrase is made of, or many small numbers.
 * Each has to stand alone: the letters and digits inside an address are not words or numbers.
 */
const PHRASE_WORDS = new RegExp(`(?<![a-z0-9])[a-z]{3,8}(?:[^a-z0-9]+(?:\\d+[^a-z0-9]+)*[a-z]{3,8}){${PARTS - 1}}(?![a-z0-9])`, "i");
const SMALL_NUMBERS = /(?<![a-z0-9])\d{1,3}(?:[^a-z0-9]+\d{1,3}){31}(?![a-z0-9])/i;
/** A web address, with or without its scheme. */
const LINK = /^(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,24}(?::\d{1,5})?[/?#]\S*$/i;
/** Longer than anything `research` takes, so it is refused without a closer look. */
const TOO_LONG = 4000;

/** `s` as it would be read after a link is decoded, also when it was encoded more than once. */
function decoded(s) {
  let out = s;
  for (let i = 0; i < 5 && out.includes("%"); i++) out = out.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
  return out;
}

/**
 * Why `value` is not to be sent: "key" (a private key, or a transaction hash), "parts" (a phrase or a list of numbers), "long", or null.
 * `slug`: it stands where one of Sato Hub's slugs does.
 */
export function keyMaterial(value, { slug = false } = {}) {
  const typed = String(value ?? "").normalize("NFKC");
  if (typed.length > TOO_LONG) return "long";
  const many = slug && /^[a-z0-9-]+$/.test(typed) ? null : LINK.test(typed.trim()) ? LINKED_PARTS : ANY_PARTS;
  for (const s of new Set([typed, decoded(typed)])) {
    if (KEY_RUN.test(s) || KEY_RUN.test(s.replace(/[\s,;:.|"'`_-]/g, "")) || LONG_BASE58.test(s) || BASE64_KEY.test(s)) return "key";
    if (many?.test(s) || PHRASE_WORDS.test(s) || SMALL_NUMBERS.test(s)) return "parts";
  }
  return null;
}

const WHY = {
  key: "has the shape of a private key or a transaction hash",
  parts: `has ${PARTS} or more parts, as a recovery phrase or a key written as numbers does`,
  long: "is longer than any name, address or link",
};
/** The sentence for it. What was typed is not in it. */
export const keyMaterialText = (name, why) => `${name} ${WHY[why]}. It was not sent anywhere. Research takes public names and addresses only`;

/** No run of letters, digits, "_" and "-" longer than `max`: 32 bytes in base64 are one run of 43, longer than the names Sato Hub uses. */
export const noWordOver = (s, max) => !new RegExp(`[\\p{L}\\p{N}_-]{${max + 1}}`, "u").test(s);

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const isAddress = (s) => ADDRESS.test(s) || MINT.test(s);
/**
 * What `research token` takes: a 0x address, a mint, either with a chain in front ("base:0x...", "solana/<mint>"), or a link. Returns
 * { address, chain } (a link: both null, Sato Hub reads it), or null when it is none of these.
 */
export function tokenInput(s) {
  const [, chain = null, address] = /^(?:([a-z][a-z0-9-]{1,19})[:/])?([^:/]+)$/i.exec(s) ?? [];
  if (address !== undefined && isAddress(address)) return { address, chain };
  return LINK.test(s) ? { address: null, chain: null } : null;
}
