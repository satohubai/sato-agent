// What `hideRpc` hides, as a table: many shapes of an owner's RPC address against many texts that can repeat a part of it. Each text goes
// through the code of today and through the code of e516938 (test/fixtures/rpc-redact-e516938.js), which replaced every URL on the owner's
// host. The rule: what that version hid stays hidden, except in the cases of SHOWN_NOW, each with its reason. Every key is made up.

import assert from "node:assert/strict";
import test from "node:test";
import { hideRpc } from "../src/rpc-redact.js";
import { hideRpc as before } from "./fixtures/rpc-redact-e516938.js";

const H = "rpc.example";
const at = (address) => ({ SATO_AGENT_BASE_RPC: address });

/**
 * The owner's addresses: [address, the words of it that can be a key, the words of it that are the ordinary name of a parameter]. A key can
 * stand where a name does ("?<key>==", "?<key>=1"): then it is a key here, and no name.
 */
const ADDRESSES = [
  // Plain words, the ones a rule about "looks like a key" misses.
  ["https://rpc.example/rpc/correct-horse-battery", ["correct", "horse", "battery"]],
  ["https://rpc.example/correct-horse-battery", ["correct", "horse", "battery"]],
  ["https://rpc.example/correct_horse_battery/base", ["correct", "horse", "battery", "correct_horse_battery"]],
  ["https://rpc.example/v2/correct.horse.battery/", ["correct", "horse", "battery"]],
  ["https://rpc.example/mysecretpath/base", ["mysecretpath"]],
  ["https://rpc.example/mysecretpath", ["mysecretpath"]],
  ["https://rpc.example/base/mysecretpath", ["mysecretpath"]],
  ["https://rpc.example/ab/mysecretpath/cd/rpc", ["ab", "mysecretpath", "cd"]],
  ["https://rpc.example/hidden-door/v1", ["door"]],
  ["https://rpc.example/x402/premium", ["premium"]],
  ["https://rpc.example/v2/pools", ["pools"]],
  ["https://rpc.example/v3/lowerkey", ["lowerkey"]],
  ["https://rpc.example/opensesame7", ["opensesame7"]],
  ["https://rpc.example/v2/shkey7", ["shkey7"]],
  ["https://rpc.example/zq9", ["zq9"]],
  // The query.
  ["https://rpc.example/?k=abcdefghij", ["abcdefghij"], ["k"]],
  ["https://rpc.example/?apikey=abcdefghij", ["abcdefghij"], ["apikey"]],
  ["https://rpc.example/?api-key=demo", ["demo"], ["api", "key"]],
  ["https://rpc.example/?token=base", ["base"], ["token"]],
  ["https://rpc.example/?Abc123x", ["Abc123x"]],
  ["https://rpc.example/?abcdefghij", ["abcdefghij"]],
  ["https://rpc.example/rpc?network=base&dkey=correct-horse", ["correct", "horse"], ["network", "dkey"]],
  ["https://rpc.example/mysecretpath?network=mainnet", ["mysecretpath"], ["network"]],
  ["https://rpc.example/?id=ab12cd7&network=mainnet", ["ab12cd7"], ["id", "network"]],
  ["https://rpc.example/?network=mainnet&note=two words here", ["two", "words", "here"], ["network", "note"]],
  // Keys that look like one.
  ["https://rpc.example/v2/FAKEPATHKEY0123456789abcdef", ["FAKEPATHKEY0123456789abcdef"]],
  ["https://rpc.example/FAKE-PATH-KEY-0123/base-mainnet", ["FAKE", "PATH", "KEY", "0123"]],
  ["https://rpc.example/?apikey=FAKEQUERYKEY0123456789", ["FAKEQUERYKEY0123456789"], ["apikey"]],
  ["https://rpc.example/v2/fake%2Bkey%2F0123456789", ["fake", "2Bkey", "0123456789"]],
  // A key in the place of a parameter's name.
  ["https://rpc.example/?FAKEKEY0123456789==", ["FAKEKEY0123456789"]],
  ["https://rpc.example/?FAKEKEY0123456789=", ["FAKEKEY0123456789"]],
  ["https://rpc.example/?FAKEKEY0123456789=1", ["FAKEKEY0123456789"]],
  ["https://rpc.example/?FAKEKEY0123456789=base", ["FAKEKEY0123456789"]],
  ["https://rpc.example/rpc?network=base&FAKEKEY0123456789==&apikey=OTHERKEY9876543210", ["FAKEKEY0123456789", "OTHERKEY9876543210"], ["network", "apikey"]],
  ["https://rpc.example/?FAKEKEY0123456789=1&network=mainnet", ["FAKEKEY0123456789"], ["network"]],
  ["https://rpc.example/?FAKEKEY0123456789%3D%3D", ["FAKEKEY0123456789"]],
  ["https://rpc.example/?fake%2Bkey%2F0123456789==", ["fake", "2Bkey", "0123456789"]],
  ["https://rpc.example/?fake%2Bkey%2F0123456789=1", ["fake", "2Bkey", "0123456789"]],
  // A port, a login, a fragment, another way to write it.
  ["https://rpc.example:8545/rpc/correct-horse-battery", ["correct", "horse", "battery"]],
  ["http://rpc.example/mysecretpath/base", ["mysecretpath"]],
  ["HTTPS://RPC.Example:443/mysecretpath/base", ["mysecretpath"]],
  ["https://owner:correcthorse@rpc.example/", ["owner", "correcthorse"]],
  ["https://owner:correcthorse@rpc.example/v2/base", ["owner", "correcthorse"]],
  ["https://rpc.example/rpc#mysecretpath", ["mysecretpath"]],
  ["https://FAKEKEY0123456789==@rpc.example/", ["FAKEKEY0123456789"]],
  ["https://rpc.example/rpc#FAKEKEY0123456789==", ["FAKEKEY0123456789"]],
  // Public words only: nothing in them is a key.
  ["https://rpc.example/x402", []],
  ["https://rpc.example/v2/base-mainnet", []],
  ["https://rpc.example/ext/bc/C/rpc", ["ext", "bc"]],
  ["https://rpc.example/?network=mainnet", [], ["network"]],
  ["https://rpc.example/x402?network=base", [], ["network"]],
];

const enc = encodeURIComponent;
/** What can repeat a part of the address: [name, the texts for one address]. */
const TEXTS = [
  ["the address", ({ a }) => [a, `failed: ${a}`, `(${a}).`, `"${a}", again`, `[${a}]`, `<${a}>`, a.toUpperCase(), `${a}/`]],
  ["the address, encoded", ({ a }) => [enc(a), `to=${enc(enc(a))}`, encodeURI(a), JSON.stringify({ at: a }).replaceAll("/", "\\/")]],
  ["the address with a default port", ({ a }) => [a.replace(H, `${H}:443`).replace(":443:", ":")]],
  ["the address and more", ({ a }) => ["/x", "?x=1", "&x=1", "#top", "/x402/premium", "/../y", "/?q=2", ",x"].map((s) => `at ${a}${s} again`)],
  ["the address, cut short", ({ a, afterHost }) => cuts(a, afterHost).flatMap((c) => [`at ${c}…`, `at ${c}`, `at ${c}...`, `at ${c}***`, `at ${c}…/x402`])],
  ["the address, encoded, cut short and marked", ({ a, afterHost }) => cuts(enc(a), enc(a.slice(0, afterHost)).length).map((c) => `at ${c}***&x=1`)],
  ["the address, encoded and cut short", ({ a, afterHost }) => cuts(enc(a), enc(a.slice(0, afterHost)).length).map((c) => `at ${c}…`)],
  ["the path and query alone", ({ path, pathname }) => [`Cannot POST ${path}`, `Cannot GET ${path}.`, `"${path}"`, `url=${path}`, `Cannot POST ${pathname}`, `at ${enc(path)}`, `at ${path.replaceAll("/", "\\/")}`, `Cannot POST ${path}/x`, `Cannot POST ${path}&x=1`]],
  ["the path and query, cut short", ({ path }) => cuts(path, 0).map((c) => `Cannot POST ${c}…`)],
  ["the host and path without http", ({ host, path }) => [`${host}${path}`, `at ${host}${path}/x`, `wss://${host}${path}`]],
  ["a value on the host, in another place", ({ values, host, scheme }) => values.flatMap((v) => [`${scheme}//${host}/${v}`, `${scheme}//${host}/x402/${v}`, `${scheme}//${host}/x402/${v}/report`, `${scheme}//${host}/x402?other=${v}`, `${scheme}//${host}/x402?${v}`, `${scheme}//${host}/x402?from=${enc(`/a/${v}`)}`, `${scheme}//${host}/x402#${v}`, `${scheme}//${host}/${v.toUpperCase()}`])],
  ["a value alone", ({ values }) => values.flatMap((v) => [`key ${v} is not known`, `key "${v}"`, `key=${v}`, v])],
  ["a pair alone", ({ pairs }) => pairs.flatMap((p) => [`bad ${p}`, `bad ${p}.`, `bad ${enc(p)}`, `GET /other?${p}`, `bad ${p.slice(0, -2)}…`])],
  ["the login", ({ url }) => (url.username ? [`https://owner:${url.password.slice(0, 4)}`, `${url.username}:${url.password}`, `Basic ${btoa(`${url.username}:${url.password}`)}`] : [])],
  // The other side: what a person has to be able to read.
  ["another page on the host", ({ scheme, host }) => PAGES.map((p) => `Pay 0.01 USDC for ${scheme}//${host}${p}`)],
  ["another page on the host, encoded", ({ scheme, host }) => PAGES.map((p) => `to=${enc(`${scheme}//${host}${p}`)}`)],
  ["another site", ({ path }) => [`https://shop.example/x402/report?day=2026-12-22`, "https://shop.example/v2/base-mainnet/orders", "https://shop.example/x402?network=base", "https://shop.example/x402?network=mainnet&day=1", `https://shop.example${path}`, "https://rpc.example.org/x402/report", "https://my-rpc.example/x402"]],
  ["a parameter's name in a sentence", () => ["The network fee is paid in ETH.", "network=testnet is not served here", "set an api-key first", "api-key=other", "the API-KEY header", "apikey: missing", "no token of that name", "a note about the network"]],
  ["a sentence", () => SENTENCES],
];
const PAGES = ["/", "/x402", "/x402/report", "/x402/report?day=2026-12-22", "/v2/orders", "/orders?network=testnet", "/x402/base/orders"];
const SENTENCES = [
  "Sent 1 USDC on base to 0x1111111111111111111111111111111111111111",
  `https://basescan.org/tx/0x${"ab".repeat(32)}`,
  "execution reverted: v2 pool on base-mainnet has no liquidity",
  "https://mainnet.base.org: HTTP 429",
  "https://arb1.arbitrum.io/rpc and https://bsc-dataseed.bnbchain.org did not answer",
  "https://api.mainnet-beta.solana.com",
  "Correct the amount and/or the address, then run it again.",
  "12.5 USDC (0.0042 ETH) at 1/2 of the price",
  "HTTP request failed. Status: 403. Details: Forbidden",
  "sato-agent register --resume 99046 --name 'Sato Base Agent'",
  "/Users/owner/agent/ledger.jsonl",
  "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
  "",
];

/** `s` cut after each character past `from`. */
const cuts = (s, from) => Array.from({ length: Math.max(0, s.length - from - 2) }, (_, i) => s.slice(0, from + 2 + i));

function about(address, names = []) {
  const url = new URL(address);
  const authority = /^[a-z]+:\/\/[^/?#]*/i.exec(address)[0];
  const query = url.search.slice(1).split("&").filter(Boolean);
  // A name that is not one of `names` is a key, in itself and with the "=" behind it.
  const keyNames = query.filter((p) => p.includes("=")).map((p) => p.slice(0, p.indexOf("="))).filter((n) => !words(n).every((w) => names.includes(w)));
  const padded = query.filter((p) => /^[^=]+=+$/.test(p));
  const values = [url.password, ...url.pathname.split("/"), ...query.map((p) => p.slice(p.indexOf("=") + 1)), ...keyNames, ...padded, url.hash.slice(1)].filter((v) => v.length > 1 && !/^=+$/.test(v));
  return { a: address, url, host: url.host, scheme: url.protocol, afterHost: authority.length, path: `${url.pathname}${url.search}${url.hash}`, pathname: url.pathname, values, pairs: query.filter((p) => p.includes("=")) };
}
const words = (s) => s.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
/** The words `now` shows and `then` did not, in order. The placeholder and the host are not from the text. */
function more(now, then) {
  const left = words(then);
  return words(now.replaceAll("[hidden]", " ")).filter((w) => {
    const i = left.indexOf(w);
    if (i >= 0) left.splice(i, 1);
    return i < 0;
  });
}

const nameOf = (names) => (w) => names.some((n) => n === w || (w.length >= 2 && n.startsWith(w)));
/** Is this word a part of a key: a whole word of it, or the start of one from two letters on? The name of a parameter can be one too. */
const keyWord = (secrets, names) => (w) => secrets.some((s) => s.toLowerCase() === w || (w.length >= 2 && !names.includes(w) && s.toLowerCase().startsWith(w)));
const inAddress = (text) => /:\/\/|%3A%2F%2F/i.test(text);
/**
 * Every case in which today's code shows more than e516938 did, with its reason. `is(case)`: does the reason apply to it? A key is in none of
 * them: that is asserted for every case, whatever its reason.
 */
const SHOWN_NOW = {
  "the name of a parameter that is an ordinary word (or the start of one), not a key; its value is hidden as before": ({ extra, names, secrets }) => extra.every((w) => nameOf(names)(w) && !secrets.some((s) => s.toLowerCase() === w)),
  "another page on the owner's host that holds no part of the address that can be a key: the owner has to see what is paid for": ({ shape, holds }) => shape.startsWith("another page on the host") && !holds,
  "a public word of the address (a network, a version, a route) in another page on the host": ({ shape, value }) => shape === "a value on the host, in another place" && !value,
  "a page under an address of public words only, which holds no key (\"/x402\" and \"/x402/report\")": ({ shape, secrets }) => shape === "the address and more" && !secrets.length,
  "a path or a pair of public words only, inside a web address that is not the owner's": ({ shape, text }) => (shape === "another site" || shape === "the host and path without http") && inAddress(text),
  "the host and a slash or a question mark, cut there: nothing of the path or the query is shown": ({ shape, text }) => shape.includes("cut short") && /(\/|%2F?|\?|%3F?)%?(…|\.{3}|\*{3})?(\/x402|&x=1)?$/.test(text),
};

test("what e516938 hid of an RPC address stays hidden, except where a reason is given here, and never a key", () => {
  const used = new Map();
  let cases = 0;
  for (const [address, secrets, names = []] of ADDRESSES) {
    const it = about(address, names);
    const secret = keyWord(secrets, names);
    // Every parameter's name is declared: an ordinary one in `names`, a key in the secrets. None is taken for a name in silence.
    for (const [n] of new URL(address).searchParams) for (const w of words(n)) assert.ok(names.includes(w) || secrets.some((s) => s.toLowerCase().endsWith(w)), `${address}: is "${w}" a name or a key?`);
    for (const [shape, texts] of TEXTS) {
      for (const text of texts(it)) {
        cases++;
        const [now, then] = [hideRpc(text, at(address)), before(text, at(address))];
        const where = `${address}\n  ${shape}: ${text}\n  e516938: ${then}\n  now:     ${now}`;
        assert.equal(hideRpc(now, at(address)), now, `the same when it is hidden twice\n${where}`);
        const extra = more(now, then);
        if (!extra.length) continue;
        assert.deepEqual(extra.filter((w) => secret(w) && !nameOf(names)(w)), [], `a part of a key\n${where}`);
        const inText = words(text);
        const reason = Object.entries(SHOWN_NOW).find(([, is]) => is({ shape, text, extra, names, secrets, holds: inText.some((w) => secrets.some((s) => s.toLowerCase() === w)), value: inText.slice(2).some((w) => secrets.some((s) => s.toLowerCase() === w)) }));
        assert.ok(reason, `shown now, and no reason is given for it\n${where}`);
        used.set(reason[0], (used.get(reason[0]) ?? 0) + 1);
      }
    }
  }
  assert.ok(cases > 8000, `${cases} cases`);
  assert.deepEqual([...used.keys()].sort(), Object.keys(SHOWN_NOW).sort(), "every reason is needed");
});

test("no word of a key is left where the text repeats the address, its path, its query or a value of it on the host", () => {
  const shapes = ["the address", "the address, encoded", "the address with a default port", "the address and more", "the address, cut short", "the path and query alone", "the host and path without http", "a value on the host, in another place", "a pair alone"];
  for (const [address, secrets, names] of ADDRESSES) {
    for (const [shape, texts] of TEXTS.filter(([name]) => shapes.includes(name))) {
      for (const text of texts(about(address, names))) {
        const now = hideRpc(text, at(address));
        const left = words(now.replaceAll("[hidden]", " "));
        assert.deepEqual(secrets.map((s) => s.toLowerCase()).filter((s) => left.includes(s)), [], `${address}\n  ${shape}: ${text}\n  now: ${now}`);
      }
    }
  }
});

test("a plain-looking key in the path or the query is hidden, whichever way the RPC repeats it", () => {
  for (const [address, text, left] of [
    ["https://rpc.example/rpc/correct-horse-battery", "Cannot POST /rpc/correct-horse-battery", "Cannot POST [hidden]"],
    ["https://rpc.example/rpc/correct-horse-battery", "Cannot POST /rpc/correct-hor…", "Cannot POST [hidden]…"],
    ["https://rpc.example/rpc/correct-horse-battery", "at https://rpc.example/rpc/correct-hor…", "at rpc.example…"],
    ["https://rpc.example/rpc/correct-horse-battery", "at https://rpc.example/rpc/c…", "at rpc.example…"],
    ["https://rpc.example/rpc/correct-horse-battery", "at https://rpc.example/r…", "at rpc.example…"],
    ["https://rpc.example/rpc/correct-horse-battery", "at https://rpc.example/rpc/correct-horse-battery/x", "at rpc.example"],
    ["https://rpc.example/rpc/correct-horse-battery", "at https://rpc.example/rpc/correct-horse-battery?x=1", "at rpc.example"],
    ["https://rpc.example/mysecretpath/base", "Cannot POST /mysecretpath/base", "Cannot POST [hidden]"],
    ["https://rpc.example/?k=abcdefghij", "Cannot GET /?k=abcdefghij", "Cannot GET [hidden]"],
    ["https://rpc.example/?apikey=abcdefghij", "at https://rpc.example/?token=abcdefghij", "at rpc.example"],
    ["https://rpc.example/?apikey=abcdefghij", "at https://rpc.example/v2/abcdefghij", "at rpc.example"],
    ["https://rpc.example/?Abc123x", "Cannot GET /?Abc123x", "Cannot GET [hidden]"],
    // A part of the key in another place on the host, a second key behind the first, and a value with more behind it.
    ["https://rpc.example/rpc/correct-horse-battery", "at https://rpc.example/x402?day=hor, again", "at https://rpc.example/x402?day=hor, again"],
    ["https://rpc.example/rpc/correct-horse-battery", "at https://rpc.example/x402?day=horse, again", "at rpc.example, again"],
    ["https://rpc.example/rpc/correct-horse-battery", "at https://rpc.example/x402?day=cor, again", "at rpc.example, again"],
    ["https://rpc.example/?k=correct&k=mysecretpath", "at https://shop.example/?k=correct&k=mysec", "at https://shop.example/?k=[hidden]&k=[hidden]"],
    ["https://rpc.example/?dkey=battery", "at ?dkey=batte?x=1", "at ?dkey=[hidden]"],
  ]) {
    assert.equal(hideRpc(text, at(address)), left, `${address}: ${text}`);
  }
});

test("a key in the place of a parameter's name is hidden, by itself, with its padding, in a pair and in another address; an ordinary name is not", () => {
  const K = "FAKEKEY0123456789";
  for (const [address, text, left] of [
    [`https://rpc.example/?${K}==`, `invalid key ${K}==`, "invalid key [hidden]"],
    [`https://rpc.example/?${K}==`, `key ${K} is not known`, "key [hidden] is not known"],
    [`https://rpc.example/?${K}==`, `key ${K.slice(0, 9)}… is not known`, "key [hidden]… is not known"],
    [`https://rpc.example/?${K}==`, `https://rpc.example/x402?k=${K}`, "rpc.example"],
    [`https://rpc.example/?${K}==`, `at k%3D${K}%3D%3D and k%3D${K}`, "at k%3D[hidden] and k%3D[hidden]"],
    [`https://rpc.example/?${K}=`, `https://rpc.example/?${K}=&x=1`, "rpc.example"],
    [`https://rpc.example/?${K}=1`, `bad ${K}=1, ${K}=2, ${K}`, "bad [hidden], [hidden]=2, [hidden]"],
    [`https://rpc.example/?${K}=1`, `https://rpc.example/x402?k=${K}`, "rpc.example"],
    [`https://rpc.example/?${K}=1`, "https://rpc.example/x402/report?day=1", "https://rpc.example/x402/report?day=1"],
    [`https://rpc.example/?a=1&${K}==&token=base`, `bad ${K}== or token=base`, "bad [hidden] or token=[hidden]"],
    ["https://rpc.example/?FAKE%2BKEY%2F0123456789==", "key FAKE+KEY/0123456789== or FAKE%2BKEY%2F0123456789", "key [hidden] or [hidden]"],
    ["https://rpc.example/?FAKE%2BKEY%2F0123456789=1", "key FAKE+KEY/0123456789 or FAKE%2BKEY%2F0123456789=1", "key [hidden] or [hidden]"],
    [`https://rpc.example/?==${K}`, `key ${K}`, "key [hidden]"],
    // A plain word without a value can be a key inside an address; by itself it is a word.
    ["https://rpc.example/?mysecretpath=", "https://rpc.example/x402?k=mysecretpath", "rpc.example"],
    ["https://rpc.example/?premium==", "a premium page", "a premium page"],
    ["https://rpc.example/?mainnet==", "Solana mainnet", "Solana mainnet"],
    // Ordinary names, without a value, with one, and with a digit in them.
    ...["apikey", "token", "network", "x-api-key", "x%2Dapi%2Dkey", "projectId", "x402Version", "chain-8453"].flatMap((name) => ["", "=", "1"].map((v) => [`https://rpc.example/?${name}=${v}`, `no ${decodeURIComponent(name)} was given: https://rpc.example/x402?${name}=other`, `no ${decodeURIComponent(name)} was given: https://rpc.example/x402?${name}=other`])),
    ["https://rpc.example/?maxRetries=3", "maxRetries is too high", "maxRetries is too high"],
    // Still shown, and the README says so: with a value behind it and no digit in it, a key cannot be told from a name like the one above.
    ["https://rpc.example/?AbCdEfGhIjKl=1", "key AbCdEfGhIjKl is not known", "key AbCdEfGhIjKl is not known"],
  ]) {
    assert.equal(hideRpc(text, at(address)), left, `${address}: ${text}`);
  }
});

test("sentences, public addresses, hashes, amounts and other pages stay as they are, whatever the owner's address holds", () => {
  for (const [address, secrets] of ADDRESSES) {
    const it = about(address);
    for (const text of SENTENCES) assert.equal(hideRpc(text, at(address)), text, address);
    for (const [shape, texts] of TEXTS.filter(([name]) => name.startsWith("another page on the host") || name === "a parameter's name in a sentence")) {
      // A page that is the owner's address or the start of it ("/x402" of "/x402/premium") is the owner's address, and one can hold a key.
      const own = (text) => PAGES.some((p) => p !== "/" && it.path.startsWith(p) && decodeURIComponent(text).endsWith(p)) || words(decodeURIComponent(text)).some((w) => secrets.includes(w));
      for (const text of texts(it)) if (!own(text)) assert.equal(hideRpc(text, at(address)), text, `${address}, ${shape}`);
    }
  }
});

test("what stays visible: a key of plain words, or a short one, by itself, away from the address, its path and its parameter's name", () => {
  // The README says so. Hiding these words everywhere would take ordinary words out of ordinary sentences.
  for (const [address, text] of [
    ["https://rpc.example/rpc/correct-horse-battery", "key correct-horse-battery is not known"],
    ["https://rpc.example/?apikey=abcdefghij", "key abcdefghij is not known"],
    ["https://rpc.example/mysecretpath/base", "mysecretpath: no such project"],
    ["https://rpc.example/v2/shkey7", "key shkey7 is not known"], // shorter than 8 characters
  ]) {
    assert.equal(hideRpc(text, at(address)), text);
    assert.equal(before(text, at(address)), text, "as before");
  }
});

test("a text four times as long takes about four times as long, not sixteen", () => {
  const env = at("https://owner:correcthorse@rpc.example/rpc/correct-horse-battery?network=mainnet&apikey=FAKEQUERYKEY0123456789&FAKENAMEKEY0123==");
  const known = at("https://rpc.example/v2/base-mainnet?network=mainnet");
  const units = ["a", "/", "/a", "%", "%2F", ".", "\\/", "?a=", "=", "https://", "http://a@", "https://rpc.example/", "https://rpc.example/x402 ", "rpc.example/", "network=mainnet", "network=", "/rpc/correct-horse-batterx ", "/rpc/correct-horse", "FAKEQU", "FAKENA", "correct-"];
  const shapes = units.map((unit) => ["", unit, ""]);
  for (const unit of ["/", ".", "…", "%25", "?"]) shapes.push(["https://rpc.example/x402", unit, "a"], ["/rpc", unit, "a"]);
  const text = ([head, unit, tail], n) => `${head}${unit.repeat(Math.ceil(n / unit.length))}${tail}`;
  /** Processor time, not time on the clock: other programs on a busy computer do not count. The best of three. */
  const cost = (s, e) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const from = process.cpuUsage();
      hideRpc(s, e);
      const { user, system } = process.cpuUsage(from);
      best = Math.min(best, (user + system) / 1000);
    }
    return best;
  };
  for (const shape of shapes) {
    for (const e of [env, known]) {
      const [short, long] = [cost(text(shape, 50_000), e), cost(text(shape, 200_000), e)];
      const what = `${shape.join("|")}: ${short.toFixed(1)} ms of processor time for 50,000 characters, ${long.toFixed(1)} ms for 200,000`;
      assert.ok(long < 20_000, what);
      // Below 20 ms the clock and the garbage collector decide the ratio, and nothing takes long.
      assert.ok(long < 20 || long / short < 8, what);
    }
  }
});
