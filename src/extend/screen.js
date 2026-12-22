// What may be handed to an extension. Arguments, launch arguments and the values of the variables the owner names are looked at before
// anything is started or sent. What looks like a private key, a recovery phrase or one of this kit's credentials is refused, and what
// was typed is never repeated.

import { home } from "../store.js";
import { keyMaterial } from "../research/typed.js";

const PHRASE_WORDS = 12;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;
const PEM_KEY = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY/;
const LINK_SECRET = /[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@|[?&](?:api[-_]?key|access[-_]?token|token|secret|key|password)=[^&\s]{8,}/i;
const SECRET_NAME = /KEY|SECRET|TOKEN|PASSWORD|PASSPHRASE|MNEMONIC|SEED|PRIVATE|CREDENTIAL|COOKIE|SESSION|AUTH/i;
const WALLET_KEY = /(?<![0-9a-z])0x[0-9a-f]{64}(?![0-9a-z])|(?<![0-9A-Za-z])[1-9A-HJ-NP-Za-km-z]{80,90}(?![0-9A-Za-z])/i;

export async function hasPhrase(value) {
  const words = value.normalize("NFKC").toLowerCase().match(/\p{L}+/gu) ?? [];
  if (words.length < PHRASE_WORDS) return false;
  const { english } = await import("viem/accounts");
  const bip39 = new Set(english);
  let run = 0;
  for (const w of words) if ((run = bip39.has(w) ? run + 1 : 0) >= PHRASE_WORDS) return true;
  return false;
}

/** Does the text name the kit's own folder? */
export const namesKitFolder = (text) => String(text).includes(home()) || /\.sato-agent/i.test(String(text));

const byteList = (v) => v.length >= 32 && v.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
const secretsHere = (env = process.env) => Object.entries(env).filter(([name, value]) => SECRET_NAME.test(name) && typeof value === "string" && value.length >= 8).map(([, value]) => value);

/** Why `value` (any JSON value) is not to be handed to an extension, as the end of a sentence, or null. */
export async function argumentProblem(value) {
  const secrets = secretsHere();
  const values = [];
  const names = [];
  let bytes = false;
  const walk = (v) => {
    if (typeof v === "string") values.push(v);
    else if (Array.isArray(v)) {
      if (byteList(v)) bytes = true;
      v.forEach(walk);
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        names.push(k);
        walk(x);
      }
    } else if (typeof v === "number" && !Number.isSafeInteger(v) && Math.abs(v) > 1e60) bytes = true;
  };
  walk(value);
  if (bytes) return "holds a list of bytes, which is how a private key is often written";
  const strings = [...values, ...names];
  // The values together too, and the field names together: a phrase can be cut into several of either.
  for (const s of [...strings, values.join(" "), names.join(" ")]) {
    if (await hasPhrase(s)) return "has twelve or more words in a row that a recovery phrase is made of";
  }
  for (const s of strings) {
    const material = keyMaterial(s);
    if (material === "key") return "has something with the shape of a private key or a transaction hash";
    if (material === "long") return "holds a text too long to check for keys";
    if (PEM_KEY.test(s)) return "has a private key in it";
    if (JWT.test(s)) return "has something with the shape of a sign-in token";
    if (LINK_SECRET.test(s)) return "has a link with a password or an API key in it";
    if (namesKitFolder(s)) return "names this kit's own folder";
    if (secrets.some((secret) => s.includes(secret))) return "has the value of a secret from this computer's environment in it";
  }
  return null;
}

/** Why the variable `name` is never handed to an extension, or null. */
export function envNameProblem(name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(name)) return "is not the name of an environment variable (give the name only, never NAME=value)";
  if (/^(HOME|PATH|LANG|TMPDIR|TEMP|TMP|USERPROFILE|SHELL)$/i.test(name)) return "is one the kit sets or leaves out itself";
  if (/^(SATO|NODE_|LD_|DYLD_)/i.test(name) || /^PYTHON(PATH|HOME|STARTUP)$/i.test(name)) return "is one of this kit's own, or changes what a program loads";
  if (/PRIVATE_?KEY|MNEMONIC|SEED_?PHRASE|PASSPHRASE|KEYSTORE|KEYPAIR|WALLET_?KEY|SIGNER_?KEY/i.test(name)) return "is named like a wallet key, which an extension never gets";
  return null;
}

/** Why the value of a named variable is never handed over, or null. An API key is what such a variable is for, so only wallet material is refused. */
export async function envValueProblem(value) {
  if (namesKitFolder(value)) return "names this kit's own folder";
  if (WALLET_KEY.test(value) || /^\s*\[(\s*\d{1,3}\s*,){31,}/.test(value)) return "has the shape of a wallet's private key";
  if (await hasPhrase(value)) return "has the words of a recovery phrase";
  return null;
}
