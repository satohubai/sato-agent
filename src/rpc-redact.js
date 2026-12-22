// The owner's own RPC addresses, kept out of everything this kit prints and saves. The path, the query or the user name and password
// of such an address often hold an access key, and the errors of viem, of @solana/kit, of Node and of the RPC itself repeat it.
//
// `hideRpc` puts the host (with its port) in the place of the address, so an error still says which RPC it is about. It runs where text
// leaves the process: every console line (bin/sato-agent.js), the --json document (src/machine.js), every ledger line
// (src/integrity.js). It never changes an error object: src/rpc.js, src/base.js and src/solana.js read the original words to decide
// whether a call may be made again, and that decision comes first.
//
// What it recognises, for each address in the variables below:
//   - the address, as it was set or as URL writes it, percent-encoded or JSON-escaped, whole or cut short;
//   - any other http or https address on the same host and port that holds a login or a key part of it. One that holds neither is left
//     whole: a paid page can be on the RPC's own host, and the owner has to see what is paid for;
//   - on their own: its path when a key can be in it, and the parts of it that look like a key (`keyLike`), whole or cut short after MIN_CUT characters. Of a
//     query pair it is the value that is hidden, never the parameter's name;
//   - a value that is no http or https address: the name of its variable takes its place.
// What it cannot recognise: the address of a variable that is no longer set, and a key of plain lower-case letters standing by itself.

import { evmChain, evmChainKeys } from "./chains.js";

const VARIABLES = [...evmChainKeys().map((k) => evmChain(k).rpcEnv), "SATO_AGENT_SOLANA_RPC", "SATO_AGENT_RECEIPTS_RPC"];

const HIDDEN = "[hidden]";
/** A key cut short is still recognised from this many characters on; fewer give nothing away. */
const MIN_CUT = 6;

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const attempt = (f, s) => {
  try {
    return f(s);
  } catch {
    return s; // a lone "%" or half a character: there is no such form
  }
};
/** The spellings one text can come back in. */
const spellings = (s) => [s, attempt(encodeURI, s), attempt(encodeURIComponent, s), attempt(decodeURIComponent, s), JSON.stringify(s).slice(1, -1), s.replaceAll("/", "\\/"), s.replace(/\s+/g, " ")];

/**
 * Could this part of an address be a key? Everything of eight characters and more, except plain words and version numbers joined by
 * "-", "_" or "." ("base-mainnet", "v2") and an onchain address: hiding those would damage ordinary sentences and protect nothing.
 */
const keyLike = (s) => s.length >= 8 && !plain(s);
const plain = (s) => /^0x[0-9a-f]{40}$/i.test(s) || s.split(/[-_.]/).every((w) => /^([a-z]*|v?\d{1,4})$/.test(w));
/** Too short to look for by itself; next to its parameter's name or inside the address it is still hidden. */
const shortKey = (s) => s.length >= MIN_CUT && s.length < 8 && !plain(s);

/** Replace `secret`: whole, or its first `min` characters and more where the text (or the word) ends there. Any letter case. */
function replacer(secret, by, min = secret.length) {
  const start = new RegExp(escape(secret.slice(0, min)), "gi");
  const word = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
  const wordStart = word(secret[0]);
  return (text) => {
    let out = "";
    let from = 0;
    start.lastIndex = 0;
    for (let m = start.exec(text); m; m = start.exec(text)) {
      let end = m.index + m[0].length;
      let i = min;
      while (i < secret.length && text[end]?.toLowerCase() === secret[i].toLowerCase()) {
        end++;
        i++;
      }
      // Part of a longer word (a hash, an address) is not this secret.
      if ((i < secret.length && word(text[end])) || (wordStart && word(text[m.index - 1]) && i < secret.length)) {
        start.lastIndex = m.index + 1;
        continue;
      }
      out += text.slice(from, m.index) + by;
      from = start.lastIndex = end;
    }
    return out + text.slice(from);
  };
}

const COLON = "(?::|%(?:25)*3A)";
const SLASH = "(?:\\\\?/|%(?:25)*2F)";
const REST = "(?:[^\\s\"'<>\\\\`]|\\\\/)*";
/** What can stand before the host: a login. */
const LOGIN = "[^\\s/\"'<>]{0,512}(?:@|%(?:25)*40)";

/** A query parameter whose name says that its value is a key, however short or plain that value is. */
const KEY_NAME = /key|token|secret|auth|pass|pwd|cred|sig/i;
/** Words that end the path of many RPC addresses and are no key. */
const PATH_WORD = /^(ethereum|arbitrum|optimism|avalanche|endpoint|blockchain)$/;

/**
 * One address as text to compare: decoded, unescaped, lower case, without the scheme, a default port and the slashes at its end. Only
 * ASCII is decoded, letter by letter, and half an escape at the end is dropped: an address can be cut anywhere.
 */
function plainForm(s) {
  let t = s.replaceAll("\\/", "/");
  for (let i = 0; i < 3; i++) t = t.replace(/%[0-7]?$/, "").replace(/%([0-7][0-9a-f])/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return t.toLowerCase().replace(/^https?:\/\//, "").replace(/^([^/?#]*):(?:443|80)(?=[/?#]|$)/, "$1").replace(/\/+(?=[?#]|$)/, "");
}

/**
 * What of an address can be a key, by where it stands:
 *   parts  the login, the path's segments, the query's values, the fragment: a key when it looks like one (`keyLike`)
 *   words  path segments that can be one all the same: a short one (`shortKey`), and one of lower-case letters only when it is the last
 *          and has eight or more, or has sixteen or more
 *   pairs  query pairs with a short key, or with a name that says so (KEY_NAME) and a value that does not look like one
 */
function keysIn(url) {
  const segments = url.pathname.split("/").filter(Boolean);
  const query = url.search.slice(1).split("&").map((p) => [p, p.includes("=") ? p.slice(0, p.indexOf("=")) : "", p.slice(p.indexOf("=") + 1)]);
  return {
    parts: [url.username, url.password, ...segments, ...query.map(([, , v]) => v), url.hash.slice(1)].filter(Boolean),
    words: segments.filter((s, i) => shortKey(s) || (/^[a-z]+$/.test(s) && !PATH_WORD.test(s) && s.length >= (i === segments.length - 1 ? 8 : 16))),
    pairs: query.filter(([, name, v]) => name && v && (KEY_NAME.test(name) || shortKey(v)) && !spellings(v).some(keyLike)).map(([p, name, v]) => ({ pair: p, name, v })),
  };
}

/** Says of an address on the owner's host whether it is the owner's address, or holds a key part of it. */
function givesAway(value, url, { parts, words, pairs }) {
  const own = [value, url.href].map(plainForm);
  const keys = [...parts.filter((s) => spellings(s).some(keyLike)), ...words, ...pairs.map((p) => p.v)].map(plainForm);
  const finds = [...parts.flatMap(keyHiders), ...[...words, ...pairs.map((p) => p.pair)].flatMap((s) => spellings(s).map((one) => replacer(one, HIDDEN)))];
  return (text) => {
    const t = plainForm(text);
    if (own.includes(t)) return true;
    // The owner's address, cut short inside a key.
    if (own.some((o) => o.startsWith(t) && keys.some((k) => o.includes(k) && t.length > o.indexOf(k)))) return true;
    return [text, t].some((one) => finds.some((hide) => hide(one) !== one));
  };
}

/**
 * What hides one address: `whole` for the address itself, `alone` for its parts standing by themselves. `name`: the variable, or
 * variables, it was set in.
 */
function hidersFor(name, value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !/^https?:$/.test(url.protocol) || !url.hostname) {
    const by = `${name} (not a valid http or https address)`;
    // A plain word ("none") is no address and no key; replacing it would only damage other sentences.
    const whole = /[/.:@?=]/.test(value) || keyLike(value) ? [...new Set(spellings(value))].filter((s) => s.length >= MIN_CUT).map((s) => replacer(s, by, Math.min(s.length, 8))) : [];
    return { whole, alone: value.split(/[\s/?#&=@:,;\\]+/).flatMap(keyHiders) };
  }
  const { host } = url;
  const path = `${url.pathname}${url.search}${url.hash}`;
  const login = url.username || url.password ? `${url.username}${url.password ? `:${url.password}` : ""}` : "";
  if (path === "/" && !login) return { whole: [], alone: [] }; // a host and nothing else gives nothing away
  const whole = [];
  const alone = [];
  const keys = keysIn(url);
  const { parts, words, pairs } = keys;
  const holdsKey = Boolean(login || words.length || pairs.length || parts.some((s) => spellings(s).some(keyLike)));
  // As it was set and as URL writes it. First the forms with a space or a quote in them, where the general form below would stop. An
  // address without a key is only replaced where it stands alone (below): another one can start with it ("/x402" and "/x402/report").
  const forms = !holdsKey ? [] : [...new Set([value, value.replace(/\/+$/, ""), url.href, url.href.replace(/\/+$/, "")].flatMap(spellings))].sort((a, b) => b.length - a.length);
  const odd = (s) => /[\s"'<>`]/.test(s);
  for (const s of forms.filter(odd)) whole.push(replacer(s, host));
  // The same host and port, with whatever follows: replaced with a login before it, or when it is this address or gives a key part of it
  // away. A sentence's own ")" or "." stays.
  const port = url.port ? `${COLON}${url.port}(?!\\d)` : `(?:${COLON}(?:443|80)(?!\\d))?(?!${COLON}\\d)`;
  const general = new RegExp(`https?${COLON}${SLASH}{2}(${LOGIN})?${escape(url.hostname)}${port}(?![\\w-]|\\.\\w)${REST}`, "gi");
  const gives = givesAway(value, url, keys);
  whole.push((text) =>
    text.replace(general, (m, before) => {
      const end = /[).,;:\]…]*$/.exec(m)[0];
      return before || gives(m) || gives(m.slice(0, m.length - end.length)) ? `${host}${end}` : m;
    }),
  );
  for (const s of forms.filter((s) => !odd(s))) whole.push(replacer(s, host));
  if (login) {
    // Cut before the host was reached: "http://name:pass".
    for (const start of ["://", ":\\/\\/", "%3A%2F%2F"].map((s) => `${url.protocol.slice(0, -1)}${s}`)) {
      for (const l of new Set(spellings(login))) whole.push(replacer(`${start}${l}`, host, start.length + Math.min(l.length, 2)));
    }
    for (const pair of new Set(spellings(login))) if (url.password && pair.length >= 8) alone.push(replacer(pair, HIDDEN));
    alone.push(...keyHiders(Buffer.from(attempt(decodeURIComponent, login)).toString("base64")));
  }
  // On its own, as a server repeats it ("Cannot POST /v2/<key>").
  if (path.length >= 8 && holdsKey) {
    for (const p of new Set([path, path.replace(/\/+$/, "")].flatMap(spellings))) if (p.length >= 8) alone.push(replacer(p, HIDDEN));
  }
  for (const { pair, name: parameter } of pairs) for (const p of new Set(spellings(pair))) alone.push(replacer(p, `${parameter}=${HIDDEN}`));
  return { whole, alone: [...alone, ...parts.flatMap(keyHiders)] };
}

function keyHiders(part) {
  return [...new Set(spellings(part))].filter(keyLike).map((s) => replacer(s, HIDDEN, MIN_CUT));
}

let known = null; // { set, hiders } for the values seen last

function hiders(env) {
  const values = VARIABLES.map((name) => [name, String(env[name] ?? "").trim()]);
  const set = JSON.stringify(values);
  if (known?.set !== set) {
    // An EVM chain's variable can hold several addresses, separated by commas (rpcUrls, src/chains.js).
    const each = values.flatMap(([name, v]) => [...new Set([v, ...v.split(",").map((s) => s.trim())])].filter(Boolean).map((one) => [name, one, one !== v]));
    // A list is not an address of its own: only its parts are read, except where a comma belongs to one address.
    const names = new Map(); // address -> every variable it is set in: the error does not say which of them it was read from
    for (const [name, one, part] of each) if (part || !one.includes(",") || URL.canParse(one)) names.set(one, [...new Set([...(names.get(one) ?? []), name])]);
    const all = [...names].sort((a, b) => b[0].length - a[0].length).map(([one, set_in]) => hidersFor(set_in.join(" and "), one));
    known = { set, hiders: [...all.flatMap((h) => h.whole), ...all.flatMap((h) => h.alone)] }; // no address may lose its key before it is seen whole
  }
  return known.hiders;
}

/** `text` with the host in the place of every RPC address the owner set, and without the keys in them. */
export function hideRpc(text, env = process.env) {
  let t = String(text);
  for (const hide of hiders(env)) t = hide(t);
  return t;
}

/** Text a person reads, or an address: not an id, a hash, an amount or an onchain address, which must be saved exactly as they are. */
const isProse = (s) => /\s|:\/\/|%3A%2F%2F/i.test(s);

/** A ledger row with `hideRpc` run over the sentences in it. The row it is given is not changed. */
export function hideRpcInRow(value, env = process.env) {
  if (typeof value === "string") return isProse(value) ? hideRpc(value, env) : value;
  if (Array.isArray(value)) return value.map((v) => hideRpcInRow(v, env));
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, hideRpcInRow(v, env)]));
  return value;
}
