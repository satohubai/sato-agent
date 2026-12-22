// Test only: preloaded (node --import) into a spawned CLI so that nothing but a server on this computer can be reached. Every
// request is written to SATO_TEST_FETCH_LOG, one line each: "<url> <Hyperliquid type, if any>". A request to 127.0.0.1 goes
// through; Hyperliquid TESTNET is answered here, from the state file SATO_TEST_HL_STATE, when a test sets one; every other address
// (Sato Hub's fixed https://satohub.ai/.well-known/jwks.json included) is refused before it leaves. src/ knows nothing of this.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const realFetch = globalThis.fetch;
const HL = "https://api.hyperliquid-testnet.xyz";
const answer = (x) => new Response(JSON.stringify(x), { status: 200, headers: { "content-type": "application/json" } });

/** A Hyperliquid testnet with one open BTC position. It says yes to everything, so a command that signs is seen signing. */
function hyperliquid(path, body) {
  const file = process.env.SATO_TEST_HL_STATE;
  const s = JSON.parse(readFileSync(file, "utf8"));
  if (path === "/exchange") {
    const a = body.action;
    if (a.type === "approveBuilderFee") s.fee = Math.round(parseFloat(a.maxFeeRate) * 1000);
    if (a.type === "approveAgent") {
      const [name, until] = a.agentName.split(" valid_until ");
      s.agents = [{ name, address: a.agentAddress.toLowerCase(), validUntil: Number(until) }];
    }
    writeFileSync(file, JSON.stringify(s));
    if (a.type === "order") return answer({ status: "ok", response: { type: "order", data: { statuses: [{ filled: { totalSz: a.orders[0].s, avgPx: "48200.5", oid: 1, cloid: a.orders[0].c } }] } } });
    return answer({ status: "ok", response: { type: "default" } });
  }
  const position = { coin: "BTC", szi: "0.002", leverage: { type: "isolated", value: 2 }, entryPx: "48200.5", positionValue: "96.4", liquidationPx: "24489.5", marginUsed: "48.2", maxLeverage: 40 };
  return answer(
    {
      legalCheck: { ipAllowed: true, acceptedTerms: true, userAllowed: true },
      maxBuilderFee: s.fee,
      extraAgents: s.agents,
      meta: { universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }] },
      allMids: { BTC: "48200.5" },
      clearinghouseState: { marginSummary: { accountValue: "150.0", totalNtlPos: "96.4", totalRawUsd: "150.0", totalMarginUsed: "48.2" }, crossMarginSummary: {}, withdrawable: "100.0", assetPositions: [{ type: "oneWay", position }] },
      openOrders: [],
      orderStatus: { status: "unknownOid" },
    }[body.type] ?? null,
  );
}

globalThis.fetch = async (input, init) => {
  // Not an address at all: the real fetch says so without sending anything, in the words the kit would meet.
  if (!(input instanceof Request) && !URL.canParse(String(input))) return realFetch(input, init);
  const url = new URL(input instanceof Request ? input.url : String(input));
  const hl = url.origin === HL ? JSON.parse(init.body) : null;
  if (process.env.SATO_TEST_FETCH_LOG) appendFileSync(process.env.SATO_TEST_FETCH_LOG, `${url.href} ${hl?.action?.type ?? hl?.type ?? ""}`.trim() + "\n");
  if (url.hostname === "127.0.0.1") return realFetch(input, init);
  if (hl && process.env.SATO_TEST_HL_STATE) return hyperliquid(url.pathname, hl);
  throw new TypeError(`network blocked in tests: ${url.href.slice(0, 80)}`);
};
