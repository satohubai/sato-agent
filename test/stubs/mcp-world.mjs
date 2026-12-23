// Test only: preloaded (node --import, after record-run.mjs) into `sato-agent mcp` and, because NODE_OPTIONS is inherited, into every
// command it runs. It is the whole network: Sato Hub's tools (test/fixtures/research/answers.json and hub/price-preview.json), one token
// contract on Base, and the npm registry and Solana of test/receipt-fixtures.js. Any other address is refused before it leaves.
//
// Each process adds one line to SATO_TEST_RUN_LOG, "run <argv as JSON>", and each request to Sato Hub one: "asked <tool> <arguments>".
// SATO_TEST_WORLD names a JSON file, read at every request, so a test can change the world while the server runs:
//   { down: true }        nothing answers
//   { hubError: "text" }  Sato Hub's tool says that it failed, with this text
// Nothing in src/ knows about this.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { register } from "node:module";

const append = appendFileSync;
const note = (line) => append(process.env.SATO_TEST_RUN_LOG, `${line}\n`);
const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const command = process.argv.slice(2);
if (process.argv[1]?.endsWith("sato-agent.js")) note(`run ${JSON.stringify(command)}`);

const price = read("../fixtures/hub/price-preview.json");
const facts = read("../fixtures/research/answers.json").answers;
register("./pin-test-key-hooks.mjs", import.meta.url); // SATO_TEST_HUB: the key the captured price is signed with
// The captured answers are signed and dated, so the commands that look at their age are run at that time.
if (command[0] === "price") Date.now = () => Date.parse(price.answers.preview.body.meta.signature.signed_at) + 500;
if (command[0] === "research") Date.now = () => Date.parse("2026-12-22T07:05:00Z");

const json = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
const said = (text) => ({ content: [{ type: "text", text }], structuredContent: { said: text } });
// The "Sato Hub data" reads answer as their own test fixtures do; a line below replaces one.
const library = JSON.parse(readFileSync(new URL("../fixtures/hub/library.json", import.meta.url), "utf8")).answers;
const HUB = {
  ...Object.fromEntries(Object.entries(library).map(([name, answer]) => [name, () => ({ content: [], structuredContent: answer })])),
  onchain_agent_get_metrics: () => facts.market,
  onchain_agent_resolve_token: () => facts.token,
  onchain_agent_get_agent_economy: (a) => (a.venue === "x402" ? facts.economy_x402 : a.venue === "erc8004" ? facts.economy_erc8004 : facts.economy_summary),
  onchain_agent_get_trend: () => facts.trend_weekly,
  onchain_agent_get_chain_card: () => facts.chain_base,
  onchain_agent_get_contract_facts: () => facts.contracts_base,
  onchain_agent_explain_number: () => facts.number_finding,
  onchain_agent_preflight: () => ({ ...said("a dated token check"), structuredContent: { said: "a dated token check", verdict: "unknown", rule: "R9", evidence: [] } }),
  onchain_agent_check_install: () => said("what the install does"),
  onchain_agent_recommend_stack: () => ({ ...said("a stack"), structuredContent: { said: "a stack", slots: [] } }),
};

/** One ERC-20 on Base, with 18 decimals and the name and symbol "TEST". */
const TEXT = `0x${"20".padStart(64, "0")}${"4".padStart(64, "0")}${Buffer.from("TEST").toString("hex").padEnd(64, "0")}`;
const chainAnswer = ({ id, method, params }) => {
  const result = { eth_chainId: "0x2105", eth_getCode: "0x6001", eth_blockNumber: "0x1" }[method] ?? (method === "eth_call" ? (params[0].data.startsWith("0x313ce567") ? `0x${"12".padStart(64, "0")}` : TEXT) : null);
  return { jsonrpc: "2.0", id, result };
};

let packages;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  const world = existsSync(process.env.SATO_TEST_WORLD ?? "") ? JSON.parse(readFileSync(process.env.SATO_TEST_WORLD, "utf8")) : {};
  if (world.down) throw new TypeError(`fetch failed: ${url}`);
  const at = new URL(url);
  if (at.pathname === "/.well-known/jwks.json") return json({}, 503); // the kit goes by the keys it has
  if (at.pathname === "/api/swap/preview") return json(price.answers.preview.body);
  if (at.pathname === "/api/mcp") {
    const { name, arguments: args } = JSON.parse(init.body).params;
    note(`asked ${name} ${JSON.stringify(args)}`);
    const result = world.hubError ? { isError: true, content: [{ type: "text", text: world.hubError }] } : HUB[name]?.(args);
    if (!result) throw new TypeError(`the test world has no ${name}`);
    return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n\n`, { status: 200 });
  }
  if (/registry\.npmjs\.org$|solana/.test(at.hostname)) {
    packages ??= import(new URL("../receipt-fixtures.js", import.meta.url)).then((m) => m.makeWorld());
    return (await packages).fetch(url, init);
  }
  const asked = typeof init.body === "string" ? JSON.parse(init.body) : null;
  if (/base/.test(at.hostname) && asked) return json(Array.isArray(asked) ? asked.map(chainAnswer) : chainAnswer(asked));
  throw new TypeError(`network blocked in tests: ${url.slice(0, 80)}`);
};
