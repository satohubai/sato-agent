// Re-reads every wrapped BTC the registry pins (src/chains.js `wrappedBtc`) and every BTC/USD feed it prices them with, from the chain: a
// contract at that address with the symbol and decimals the registry says (Solana: the mint's program and decimals), and a Chainlink feed
// that calls itself "BTC / USD" with 8 decimals, a positive answer and an update inside the pinned `maxAgeS`. Opt-in (it reads live public RPCs):
//   SATO_AGENT_LIVE_READ=1 node --test test/wrapped-btc-live.test.js
// A chain none of whose endpoints answers is reported and skipped, not failed.

import assert from "node:assert/strict";
import test from "node:test";
import { createPublicClient, erc20Abi } from "viem";
import { address } from "@solana/kit";
import { freshHome } from "./helpers.js";

const enabled = process.env.SATO_AGENT_LIVE_READ === "1";
freshHome();
const { evmChain, evmChainKeys, chainlinkFeed, rpcUrls, wrappedBtcsOf } = await import("../src/chains.js");
const { chainTransport } = await import("../src/rpc.js");
const { parseMintAccount } = await import("../src/swap/solana.js");
const { rpc } = await import("../src/solana.js");

const FEED_ABI = [
  { type: "function", name: "description", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint80" }, { type: "int256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint80" }],
  },
];
const unreachable = (err) => /none of this chain|fetch failed|HTTP request failed|RPC Request failed|timed out|rate/i.test(`${err.message} ${err.shortMessage}`);

for (const key of evmChainKeys()) {
  const c = evmChain(key);
  const client = () => createPublicClient({ chain: c.viem, transport: chainTransport(key) });
  for (const pin of wrappedBtcsOf(key)) {
    test(`live read ${key} ${pin.symbol} ${pin.address}`, { skip: !enabled, timeout: 60_000 }, async (t) => {
      let read;
      try {
        read = await Promise.all(["symbol", "decimals"].map((functionName) => client().readContract({ address: pin.address, abi: erc20Abi, functionName })));
      } catch (err) {
        if (unreachable(err)) return t.skip(`${c.label}: no endpoint answered (${rpcUrls(key, {}).length} tried)`);
        throw err;
      }
      assert.deepEqual(read, [pin.symbol, pin.decimals]);
    });
  }
  const feed = chainlinkFeed(key, "BTC");
  if (!feed) continue;
  test(`live read ${key} BTC/USD feed ${feed.address}`, { skip: !enabled, timeout: 60_000 }, async (t) => {
    let description, decimals, round;
    try {
      const pub = client();
      [description, decimals, round] = await Promise.all(["description", "decimals", "latestRoundData"].map((functionName) => pub.readContract({ address: feed.address, abi: FEED_ABI, functionName })));
    } catch (err) {
      if (unreachable(err)) return t.skip(`${c.label}: no endpoint answered`);
      throw err;
    }
    assert.equal(description, "BTC / USD");
    assert.equal(Number(decimals), 8);
    assert.ok(round[1] > 0n, "a positive answer");
    const age = Math.floor(Date.now() / 1000) - Number(round[3]);
    assert.ok(age >= 0 && age <= feed.maxAgeS, `updated ${age}s ago; the kit allows ${feed.maxAgeS}s`);
  });
}

for (const pin of wrappedBtcsOf("solana")) {
  test(`live read solana ${pin.symbol} ${pin.mint}`, { skip: !enabled, timeout: 60_000 }, async () => {
    const { value } = await rpc().getAccountInfo(address(pin.mint), { encoding: "base64" }).send();
    const info = parseMintAccount(value, pin.mint);
    assert.deepEqual([info.program, info.decimals], [pin.program, pin.decimals]);
  });
}
