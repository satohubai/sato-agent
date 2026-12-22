// src/rpc-redact.js as it was at commit e516938, with only this line and the path of the import below changed. test/rpc-redact-table.test.js
// compares today's output with it: what it hid must stay hidden. Do not "fix" it.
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
//   - any other http or https address on the same host and port;
//   - on their own: its path, and the parts of it that look like a key (`keyLike`), whole or cut short after MIN_CUT characters;
//   - a value that is no http or https address: the name of its variable takes its place.
// What it cannot recognise: the address of a variable that is no longer set, and a key of plain lower-case letters standing by itself.

import { evmChain, evmChainKeys } from "../../src/chains.js";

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
const keyLike = (s) => s.length >= 8 && !/^0x[0-9a-f]{40}$/i.test(s) && !s.split(/[-_.]/).every((w) => /^([a-z]*|v?\d{1,4})$/.test(w));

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
  // As it was set and as URL writes it. First the forms with a space or a quote in them, where the general form below would stop.
  const forms = [...new Set([value, value.replace(/\/+$/, ""), url.href, url.href.replace(/\/+$/, "")].flatMap(spellings))].sort((a, b) => b.length - a.length);
  const odd = (s) => /[\s"'<>`]/.test(s);
  for (const s of forms.filter(odd)) whole.push(replacer(s, host));
  // The same host and port, with or without the login, with whatever follows. A sentence's own ")" or "." stays.
  const port = url.port ? `${COLON}${url.port}(?!\\d)` : `(?:${COLON}(?:443|80)(?!\\d))?(?!${COLON}\\d)`;
  const general = new RegExp(`https?${COLON}${SLASH}{2}(?:[^\\s/"'<>]{0,512}(?:@|%(?:25)*40))?${escape(url.hostname)}${port}(?![\\w-]|\\.\\w)${REST}`, "gi");
  whole.push((text) => text.replace(general, (m) => `${host}${/[).,;:\]…]*$/.exec(m)[0]}`));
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
  const parts = [url.username, url.password, ...url.pathname.split("/"), ...url.search.slice(1).split("&").flatMap((p) => [p.slice(p.indexOf("=") + 1), p]), url.hash.slice(1)].filter(Boolean);
  if (path.length >= 8 && (url.search || parts.some(keyLike) || url.pathname.split("/").filter(Boolean).length > 1)) {
    for (const p of new Set([path, path.replace(/\/+$/, "")].flatMap(spellings))) alone.push(replacer(p, HIDDEN));
  }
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
