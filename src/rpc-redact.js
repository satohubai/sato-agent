// The owner's own RPC addresses, kept out of everything this kit prints and saves. The path, the query or the user name and password
// of such an address often hold an access key, and the errors of viem, of @solana/kit, of Node and of the RPC itself repeat it.
//
// `hideRpc` puts the host (with its port) in the place of the address, so an error still says which RPC it is about. It runs where text
// leaves the process: every console line (bin/sato-agent.js), the --json document (src/machine.js), every ledger line
// (src/integrity.js). It never changes an error object: src/rpc.js, src/base.js and src/solana.js read the original words to decide
// whether a call may be made again, and that decision comes first.
//
// What it recognises, for each address in the variables below:
//   - the address, as it was set or as URL writes it, percent-encoded or JSON-escaped, whole, cut anywhere after its first path or query
//     character, or with more behind it;
//   - any other http or https address on the same host and port that holds a login or a part of it that can be a key. One that holds
//     neither is left whole: a paid page can be on the RPC's own host, and the owner has to see what is paid for;
//   - on their own: its path and query, whole or cut short inside a key; the parts of it that look like a key (`keyLike`), whole or cut
//     short after MIN_CUT characters; and the value of a query pair next to its parameter's name. The name by itself is an ordinary word,
//     unless it is a key: one without a value ("?<key>", "?<key>=="), or one that looks like a key and holds a digit ("?<key>=1");
//   - a value that is no http or https address: the name of its variable takes its place.
// Inside an address, a path segment or a query value can be a key unless it is a known network, version or route word (`knownWord`).
// Standing by itself, a plain word is a word: "premium" in a sentence stays, whatever the address holds.
// What it cannot recognise: the address of a variable that is no longer set, a key in the host name, a key of plain lower-case words
// ("correct-horse-battery") or of fewer than 8 characters standing by itself, away from the path, the parameter's name or the address, and
// a key that is the name of a parameter with a value and has no digit or fewer than 8 characters ("?AbCdEfGh=1").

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

/** Words of public RPC addresses: networks, chain ids and routes. Everything else in the path or query of an owner's address can be a key. */
const KNOWN = new Set([
  ...evmChainKeys().map((k) => String(evmChain(k).chainId)),
  ...(
    "mainnet testnet devnet sepolia amoy goerli holesky beta ethereum eth base bnb bsc arbitrum arb one nova polygon matic pos bor optimism op avalanche avax solana sol " +
    "1 10 43114 rpc jsonrpc json api evm http https ws wss node public x402"
  ).split(" "),
]);
/** "base-mainnet", "v2", "rpc", or one letter or digit, which gives nothing away. */
const knownWord = (s) => s.length < 2 || /^v\d{1,2}(\.\d{1,2}){0,2}$/i.test(s) || s.toLowerCase().split(/[-_.]/).every((w) => KNOWN.has(w) || /^v\d{1,2}$/.test(w));

const isWord = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/**
 * Replace `secret`: whole, or its first `min` characters and more where the text (or the word) ends there. Any letter case. `leave(text,
 * index)`: true where it is left as it is. `rest(text, end)`: where the text that goes with a cut one ends.
 */
function replacer(secret, by, min = secret.length, leave = () => false, rest = (_, end) => end) {
  const start = new RegExp(escape(secret.slice(0, min)), "gi");
  const wordStart = isWord(secret[0]);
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
      if ((i < secret.length && (isWord(text[end]) || (wordStart && isWord(text[m.index - 1])))) || leave(text, m.index)) {
        start.lastIndex = m.index + 1;
        continue;
      }
      if (i < secret.length) end = rest(text, end);
      out += text.slice(from, m.index) + by;
      from = start.lastIndex = end;
    }
    return out + text.slice(from);
  };
}

const COLON = "(?::|%(?:25)*3A)";
const SLASH = "(?:\\\\?/|%(?:25)*2F)";
const REST = "(?:[^\\s\"'<>\\\\`]|\\\\/)*";
/** Where the value of a query pair ends that goes on at `end`. A sentence's own ")" or "." is not part of it. */
function valueEnd(text, end) {
  let to = end;
  while (to < text.length && !/[\s"'<>`&]/.test(text[to])) to++;
  while (to > end && PUNCTUATION.includes(text[to - 1])) to--;
  return to;
}
/** What can stand before the host: a login. */
const LOGIN = "[^\\s/\"'<>]{0,512}(?:@|%(?:25)*40)";

/** A query parameter whose name says that its value is a key, however plain that value is. */
const KEY_NAME = /key|token|secret|auth|pass|pwd|cred|sig/i;

const decode = (s) => {
  let t = s.replaceAll("\\/", "/");
  for (let i = 0; i < 3; i++) t = t.replace(/%[0-7]?$/, "").replace(/%([0-7][0-9a-f])/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return t.toLowerCase();
};
/** Where the run of `chars` at the end of `s` starts. (A regular expression for this takes quadratic time on a long run elsewhere.) */
function trimmed(s, chars) {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1])) end--;
  return end;
}
/** What a sentence can put right after an address. */
const PUNCTUATION = ").,;:]…";

/**
 * One address as text to compare: decoded, unescaped, lower case, without the scheme, a default port and the slashes at its end. Only
 * ASCII is decoded, letter by letter, and half an escape at the end is dropped: an address can be cut anywhere.
 */
function plainForm(s) {
  const t = decode(s).replace(/^https?:\/\//, "").replace(/^([^/?#]*):(?:443|80)(?=[/?#]|$)/, "$1");
  const query = t.search(/[?#]/);
  const path = query < 0 ? t : t.slice(0, query);
  const rest = query < 0 ? "" : t.slice(query);
  return path.slice(0, trimmed(path, "/")) + rest.slice(0, trimmed(rest, "/"));
}

/** Is this place in the text inside a web address: anything after "://" with no space or quote between? Looks back 4,096 characters. */
function inWebAddress(text, index) {
  let from = index;
  while (from > 0 && index - from < 4096 && !/[\s"'<>`]/.test(text[from - 1])) from--;
  return /:\/\/|:\\\/\\\/|%(?:25)*3A%(?:25)*2F/i.test(text.slice(from, index));
}

const shared = (a, b) => {
  let n = 0;
  while (n < a.length && a[n] === b[n]) n++;
  return n;
};

/** Words that names of query parameters are made of, besides KNOWN: "x-api-key", "projectId". */
const NAME_WORDS = new Set("api key apikey dkey x access token accesstoken auth authorization secret password pass pwd cred credentials sig signature id project projectid app appid client clientid user userid chain chainid network cluster name version".split(" "));
/** A name of a query parameter made of such words only. */
const ordinaryName = (s) =>
  attempt(decodeURIComponent, s)
    .split(/[^\p{L}\p{N}]+|(?<=[\p{Ll}\p{N}])(?=\p{Lu})/u)
    .every((w) => w.length < 2 || KNOWN.has(w.toLowerCase()) || NAME_WORDS.has(w.toLowerCase()));
/** Is the name of a pair, "<name>=1", itself a key? One that looks like a key and has a digit in it: "maxRetries" is a name. */
const isKeyName = (s) => {
  const name = attempt(decodeURIComponent, s);
  return keyLike(name) && /\d/.test(name) && !ordinaryName(name);
};

/**
 * A parameter without a value ("?<key>", or "?<key>==" with the padding of a base64 key) as the parts that can be the key: as it stands,
 * and without the padding. A plain word only without it: "premium=" is no key, and must not take "premium" out of a sentence.
 */
function withoutValue({ pair, name, value }) {
  if (name && ordinaryName(name)) return []; // "?apikey="
  const bare = pair.replace(/^=+/, "").replace(/(?:=|%(?:25)*3D)+$/i, "");
  return [...new Set(name ? (keyLike(bare) ? [pair, bare] : [bare]) : keyLike(bare) ? [value, bare] : [value])];
}

/**
 * What of an address can be a key, by where it stands:
 *   parts    the login, the path's segments, the query's values, a parameter without one, a name that is a key, and the fragment
 *   secrets  those of them that can be a key: all but a `knownWord`, and that too under a name that says so (KEY_NAME)
 *   pairs    the query's name=value pairs. `secret`: the value can be a key. `keyName`: the name is one
 */
function keysIn(url) {
  const segments = url.pathname.split("/").filter(Boolean);
  const query = url.search.slice(1).split("&").map((p) => ({ pair: p, name: p.includes("=") ? p.slice(0, p.indexOf("=")) : "", value: p.slice(p.indexOf("=") + 1) }));
  const canBe = (s) => !spellings(s).every(knownWord);
  const hasValue = (q) => q.name && !/^=*$/.test(q.value);
  const pairs = query.filter(hasValue).map((q) => {
    const keyName = isKeyName(q.name);
    // A key can hold "key" or "sig" by chance, which says nothing about its value ("<key>=1").
    return { ...q, keyName, secret: canBe(q.value) || (!keyName && KEY_NAME.test(q.name)) };
  });
  const keyNames = pairs.filter((q) => q.keyName).map((q) => q.name);
  const others = [url.username, url.password, ...segments, ...query.filter((q) => !hasValue(q)).flatMap(withoutValue), url.hash.slice(1)].filter(Boolean);
  return { parts: [...others, ...keyNames, ...pairs.map((q) => q.value)], secrets: [...others.filter(canBe), ...keyNames, ...pairs.filter((q) => q.secret).map((q) => q.value)], pairs };
}

/**
 * Two questions about an address on the owner's host (`onHost`) and about a path without a host (`path`): is it the owner's address, whole,
 * cut short or with more behind it, or does it hold a part of it that can be a key? About a path the answer needs more of the key, or the
 * whole of it: "/rpc" in a sentence, or a file's path, is not the owner's address.
 */
function givesAway(value, url, { parts, secrets }) {
  const hostEnd = plainForm(`https://${url.host}`).length;
  const own = [...new Set([value.replace(/\/\/[^/?#]*@/, "//"), url.href.replace(/\/\/[^/?#]*@/, "//")].map(plainForm))];
  const keys = [...new Set(secrets.flatMap((s) => [decode(s), decode(attempt(decodeURIComponent, s))]))].filter(Boolean);
  const finds = parts.flatMap(keyHiders);
  // Where the first key starts in the owner's address.
  const starts = own.map((o) => Math.min(...keys.map((k) => o.indexOf(k, hostEnd)).filter((i) => i >= 0), Infinity));
  // The owner's address, whole or cut after its first path or query character, also where the text marks the cut and goes on ("/rpc/corr***").
  const cut = (t) => t.length > hostEnd + 1 && own.some((o) => o.startsWith(t));
  const upToMark = (t) => t.slice(0, t.search(/…|\.{3}|\*\*|$/)).replace(/%[0-7]?$/, "");
  // A key, or a part of one, in another place on the host: whole between two signs, its first three characters or more where the text
  // stops or goes on otherwise, any six of it in a row, or one of the words it is joined of. A public word is no part of a key.
  const starting = (t, k) => {
    const head = k.slice(0, 3);
    for (let i = t.indexOf(head, hostEnd); i >= 0; i = t.indexOf(head, i + 1)) {
      if (isWord(t[i - 1])) continue;
      let n = head.length;
      while (n < k.length && t[i + n] === k[n]) n++;
      if (n >= MIN_CUT || (!isWord(t[i + n]) && (n === k.length || !knownWord(k.slice(0, n).replace(/[^\p{L}\p{N}]+$/u, ""))))) return true;
    }
    return false;
  };
  const joined = new Set(keys.flatMap((k) => k.split(/[^\p{L}\p{N}]+/u)).filter((w) => w.length >= 3 && !knownWord(w)));
  const holds = (t) =>
    keys.some((k) => (k.length >= MIN_CUT && t.includes(k, hostEnd)) || starting(t, k)) ||
    t.slice(hostEnd).split(/[^\p{L}\p{N}%._~-]+/u).some((c) => c.split(/[^\p{L}\p{N}]+/u).some((w) => joined.has(w)) || (c.length >= MIN_CUT && !knownWord(c) && keys.some((k) => k.includes(c))));
  return {
    onHost(text) {
      const t = plainForm(text);
      if (cut(t) || cut(upToMark(t)) || holds(t)) return true;
      // The owner's address up to somewhere in its first key, then something else.
      const same = own.map((o) => shared(o, t));
      if (same.some((n, i) => n >= starts[i] + 4 || (n > starts[i] && !isWord(t[n])))) return true;
      return [text, t].some((one) => finds.some((hide) => hide(one) !== one));
    },
    path(text) {
      const t = plainForm(`https://${url.host}${text}`);
      // Whole, or with more behind it.
      if (keys.length && own.some((o) => o.length > hostEnd + 1 && t.startsWith(o) && !isWord(t[o.length]))) return true;
      return (cut(t) && own.some((o, i) => o.startsWith(t) && t.length >= starts[i] + 3)) || keys.some((k) => k.length >= 8 && t.includes(k, hostEnd));
    },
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
  const { parts, secrets, pairs } = keys;
  const holdsKey = Boolean(login || secrets.length);
  // As it was set and as URL writes it. First the forms with a space or a quote in them, where the general form below would stop. An
  // address without a key is only replaced where it stands alone (below): another one can start with it ("/x402" and "/x402/report").
  const withPort = url.port ? [] : [value.replace(/^https?:\/\/[^/?#]*/i, (m) => `${m}:${url.protocol === "https:" ? 443 : 80}`)];
  const forms = !holdsKey ? [] : [...new Set([value, value.replace(/\/+$/, ""), url.href, url.href.replace(/\/+$/, ""), ...withPort].flatMap(spellings))].sort((a, b) => b.length - a.length);
  const oddAt = (s) => s.search(/[\s"'<>`]/);
  const odd = (s) => oddAt(s) >= 0;
  for (const s of forms.filter(odd)) whole.push(replacer(s, host, oddAt(s) + 1));
  // The same host and port, with whatever follows: replaced with a login before it, or when it is this address or gives a key part of it
  // away.
  const port = url.port ? `${COLON}${url.port}(?!\\d)` : `(?:${COLON}(?:443|80)(?!\\d))?(?!${COLON}\\d)`;
  const HOST = `${escape(url.hostname)}${port}(?![\\w-]|\\.\\w)`;
  const general = new RegExp(`https?${COLON}${SLASH}{2}(${LOGIN})?${HOST}${REST}`, "gi");
  const bare = new RegExp(`(?<![\\w.%-])${HOST}(?=\\?|${SLASH})${REST}`, "gi"); // the host without http in front: "rpc.example/<key>"
  const gives = givesAway(value, url, keys);
  // `m` as it is, or `by` in its place; a sentence's own ")" or "." stays.
  const ask = (is, by) => (m, login) => {
    const end = trimmed(m, PUNCTUATION);
    return login || is(m) || is(m.slice(0, end)) ? `${by}${m.slice(end)}` : m;
  };
  whole.push((text) => text.replace(general, ask(gives.onHost, host)));
  for (const s of forms.filter((s) => !odd(s))) whole.push(replacer(s, host));
  if (login) {
    // Cut before the host was reached: "http://name:pass".
    for (const start of ["://", ":\\/\\/", "%3A%2F%2F"].map((s) => `${url.protocol.slice(0, -1)}${s}`)) {
      for (const l of new Set(spellings(login))) whole.push(replacer(`${start}${l}`, host, start.length + Math.min(l.length, 2)));
    }
    for (const pair of new Set(spellings(login))) if (url.password && pair.length >= 8) alone.push(replacer(pair, HIDDEN));
    alone.push(...keyHiders(Buffer.from(attempt(decodeURIComponent, login)).toString("base64")));
  }
  // On its own, as a server repeats it ("Cannot POST /v2/<key>"). A path or a pair of known words only ("/x402", "network=mainnet") is left
  // where it is part of a web address: that one is not the owner's, and the owner may be asked to pay it.
  if (path.length >= 8 && (url.search || parts.some(keyLike) || secrets.some((s) => s.length >= 8 || (s.length >= MIN_CUT && !plain(s))) || url.pathname.split("/").filter(Boolean).length > 1)) {
    for (const p of new Set([path, path.replace(/\/+$/, "")].flatMap(spellings))) if (p) alone.push(replacer(p, HIDDEN, p.length, holdsKey ? undefined : inWebAddress));
  }
  if (holdsKey) {
    whole.push((text) => text.replace(bare, (m) => ask(gives.onHost, host)(m)));
    // A path or a query with no host before it, whole or cut inside a key.
    const start = `(?<![\\p{L}\\p{N}._~%/\\\\)\\]-])(?!${SLASH}{2})(?:${SLASH}|\\?)`;
    const paths = new RegExp(`${start}${REST}`, "giu");
    alone.push((text) => text.replace(paths, (m) => ask(gives.path, HIDDEN)(m)));
  }
  // The whole pairs of the address first, then a value cut short together with what stands behind it: no pair may take the start of another
  // one and leave the rest of it.
  const named = pairs.filter(({ pair, name: parameter, value: v }) => pair.length >= 8 || KEY_NAME.test(parameter) || (v.length >= MIN_CUT && !plain(v))); // not "x=1"
  for (const isCut of [false, true]) {
    for (const { pair, name: parameter, secret, keyName } of named) {
      const heads = spellings(`${parameter}=`);
      const by = keyName ? HIDDEN : `${parameter}=${HIDDEN}`;
      for (const [p, min] of new Map(spellings(pair).map((p, i) => [p, Math.min(p.length, heads[i].length + 1)]))) alone.push(replacer(p, by, isCut ? min : p.length, secret || keyName ? undefined : inWebAddress, valueEnd));
    }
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
