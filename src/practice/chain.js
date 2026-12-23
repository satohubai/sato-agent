// The simulated EVM network of practice mode (docs/practice.md): an in-process stand-in that answers the RPC methods the kit
// uses, with play balances kept in the practice folder. No request leaves the computer. It knows the registry's tokens, its
// Chainlink feeds (fixed practice prices), plain transfers, exact approvals and the router's swap; any other contract call
// reverts, never pretends.

import { custom, decodeFunctionData, encodeFunctionResult, keccak256, parseAbi, parseTransaction, parseUnits, recoverTransactionAddress, toHex, zeroAddress } from "viem";
import { NATIVE_PLACEHOLDER, evmChain } from "../chains.js";
import { paths, readJson } from "../store.js";
import { KYBER_ROUTER_ABI } from "../swap/kyber-abi.js";
import { PRACTICE_PRICES, PRACTICE_START, changeState, loadState } from "./state.js";

const ERC20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function name() view returns (string)",
  "function allowance(address,address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
  "function approve(address,uint256) returns (bool)",
]);
const FEED = parseAbi([
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
]);
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const NATIVE = NATIVE_PLACEHOLDER.toLowerCase();
const GAS = Object.freeze({ native: 21_000n, approve: 50_000n, transfer: 65_000n, swap: 220_000n, read: 30_000n });
const lc = (a) => String(a).toLowerCase();
/** A fixed, made-up L1 data fee for Base and Optimism: quoted by the practice oracle and taken from the play balance, as gas is. */
export const PRACTICE_L1_FEE_WEI = 1_000_000_000n;
const L1_ORACLE = parseAbi(["function getL1Fee(bytes) view returns (uint256)"]);
const word = (a) => `0x${lc(a).slice(2).padStart(64, "0")}`;

function tokensOf(spec) {
  const others = Array.isArray(spec.otherStables) ? spec.otherStables : Object.values(spec.otherStables ?? {});
  const list = [...Object.values(spec.stables), ...others, ...(spec.wrappedBtc ?? [])];
  return new Map(list.filter((t) => t?.address).map((t) => [lc(t.address), t]));
}
const priceOf = (symbol, token) => (token?.address && /BTC/i.test(symbol) ? PRACTICE_PRICES.BTC : (PRACTICE_PRICES[symbol] ?? 1));

function feedsOf(spec) {
  const feeds = new Map();
  if (spec.chainlink?.native) feeds.set(lc(spec.chainlink.native.address), { price: PRACTICE_PRICES[spec.native.oracle] });
  for (const [asset, f] of Object.entries(spec.chainlink?.other ?? {})) feeds.set(lc(f.address), { price: PRACTICE_PRICES[asset] });
  if (spec.chainlink?.sequencer) feeds.set(lc(spec.chainlink.sequencer.address), { sequencer: true });
  return feeds;
}

const owner = () => {
  const w = readJson(paths.wallet());
  return w?.evm?.address ? lc(w.evm.address) : null;
};

/** This chain's part of the state, with the practice wallet's starting money put in the first time the chain is looked at. */
function chainState(state, chainKey) {
  const spec = evmChain(chainKey);
  const c = (state.evm[chainKey] ??= { block: 1000, balances: {}, allowances: {}, nonces: {}, txs: {}, seeded: null });
  const me = owner();
  if (me && c.seeded !== me) {
    c.seeded = me;
    set(c, NATIVE, me, parseUnits(PRACTICE_START.native[spec.native.symbol] ?? "0", spec.native.decimals));
    const stable = spec.stables[spec.defaultStable];
    set(c, lc(stable.address), me, parseUnits(PRACTICE_START.stable, stable.decimals));
  }
  return c;
}
const get = (c, token, who) => BigInt(c.balances[`${token}:${lc(who)}`] ?? "0");
const set = (c, token, who, units) => {
  c.balances[`${token}:${lc(who)}`] = units.toString();
};
function move(c, token, from, to, units) {
  const has = get(c, token, from);
  if (has < units) throw new Revert("transfer amount exceeds balance");
  set(c, token, from, has - units);
  set(c, token, to, get(c, token, to) + units);
}
class Revert extends Error {}
const transferLog = (token, from, to, units) => ({ address: token, topics: [TRANSFER_TOPIC, word(from), word(to)], data: toHex(units, { size: 32 }) });

function decode(abi, data) {
  try {
    return decodeFunctionData({ abi, data });
  } catch {
    return null;
  }
}
const result = (abi, functionName, value) => encodeFunctionResult({ abi, functionName, result: value });

/** One call against the chain's state, which it changes. Throws Revert. */
function run(c, chainKey, from, { to, data = "0x", value = 0n }) {
  const spec = evmChain(chainKey);
  const target = lc(to ?? "");
  const logs = [];
  if (value > 0n) {
    move(c, NATIVE, from, target, value);
    logs.push(transferLog(NATIVE_PLACEHOLDER, from, target, value));
  }
  if (!data || data === "0x") return { returnData: "0x", gas: GAS.native, logs };
  if (spec.l1FeeOracle && target === lc(spec.l1FeeOracle) && decode(L1_ORACLE, data)) return { returnData: result(L1_ORACLE, "getL1Fee", PRACTICE_L1_FEE_WEI), gas: GAS.read, logs };
  const feed = feedsOf(spec).get(target);
  if (feed) {
    const f = decode(FEED, data);
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (f?.functionName === "decimals") return { returnData: result(FEED, "decimals", 8), gas: GAS.read, logs };
    if (f?.functionName === "latestRoundData") {
      const round = feed.sequencer ? [1n, 0n, now - 1_000_000n, now - 1_000_000n, 1n] : [1n, BigInt(Math.round(feed.price * 1e8)), now, now, 1n];
      return { returnData: result(FEED, "latestRoundData", round), gas: GAS.read, logs };
    }
  }
  const tokens = tokensOf(spec);
  const token = tokens.get(target);
  if (token) {
    const f = decode(ERC20, data);
    const say = (name, v, gas = GAS.read) => ({ returnData: result(ERC20, name, v), gas, logs });
    if (f?.functionName === "balanceOf") return say("balanceOf", get(c, target, f.args[0]));
    if (f?.functionName === "decimals") return say("decimals", token.decimals);
    if (f?.functionName === "symbol") return say("symbol", token.symbol);
    if (f?.functionName === "name") return say("name", token.name ?? token.symbol);
    if (f?.functionName === "allowance") return say("allowance", BigInt(c.allowances[`${target}:${lc(f.args[0])}:${lc(f.args[1])}`] ?? "0"));
    if (f?.functionName === "approve") {
      c.allowances[`${target}:${lc(from)}:${lc(f.args[0])}`] = f.args[1].toString();
      return say("approve", true, GAS.approve);
    }
    if (f?.functionName === "transfer") {
      move(c, target, from, f.args[0], f.args[1]);
      logs.push(transferLog(token.address, from, f.args[0], f.args[1]));
      return say("transfer", true, GAS.transfer);
    }
  }
  if (spec.kyber && target === lc(spec.kyber.router)) return swap(c, chainKey, from, data, value, logs);
  throw new Revert("this contract call is not simulated in practice mode");
}

/** What a practice swap of `units` of one token buys, at the fixed practice prices. */
export function practiceQuote(chainKey, srcToken, dstToken, units) {
  const spec = evmChain(chainKey);
  const tokens = tokensOf(spec);
  const side = (a) => (lc(a) === NATIVE ? { symbol: spec.native.oracle, decimals: spec.native.decimals } : tokens.get(lc(a)));
  const [src, dst] = [side(srcToken), side(dstToken)];
  if (!src || !dst) throw new Revert("practice mode swaps only the chain's coin, stablecoins and wrapped BTC");
  const usd = (t) => BigInt(Math.round(priceOf(t.symbol, t) * 1e8));
  return (units * usd(src) * 10n ** BigInt(dst.decimals)) / (usd(dst) * 10n ** BigInt(src.decimals));
}

function swap(c, chainKey, from, data, value, logs) {
  const f = decode(KYBER_ROUTER_ABI, data);
  const d = f?.args?.[0]?.desc;
  if (!d) throw new Revert("this router call is not simulated in practice mode");
  const router = lc(evmChain(chainKey).kyber.router);
  const src = lc(d.srcToken);
  if (src === NATIVE) {
    if (value !== d.amount) throw new Revert("the value sent is not the amount sold");
  } else {
    const key = `${src}:${lc(from)}:${router}`;
    if (BigInt(c.allowances[key] ?? "0") < d.amount) throw new Revert("the router has no allowance for this amount");
    c.allowances[key] = (BigInt(c.allowances[key]) - d.amount).toString();
    move(c, src, from, router, d.amount);
    logs.push(transferLog(d.srcToken, from, router, d.amount));
  }
  const out = practiceQuote(chainKey, d.srcToken, d.dstToken, d.amount);
  if (out < d.minReturnAmount) throw new Revert("less than the minimum would be received");
  const dst = lc(d.dstToken);
  set(c, dst, d.dstReceiver, get(c, dst, d.dstReceiver) + out);
  logs.push(transferLog(dst === NATIVE ? NATIVE_PLACEHOLDER : d.dstToken, router, d.dstReceiver, out));
  return { returnData: "0x", gas: GAS.swap, logs };
}

const fees = (chainKey) => (evmChain(chainKey).simulation.zeroBaseFee ? { base: 0n, tip: 50_000_000n } : { base: 5_000_000n, tip: 1_000_000n });
const blockHash = (chainKey, n) => keccak256(toHex(`practice:${chainKey}:${n}`));
function block(chainKey, number) {
  return {
    number: toHex(number),
    hash: blockHash(chainKey, number),
    parentHash: blockHash(chainKey, number - 1),
    timestamp: toHex(Math.floor(Date.now() / 1000)),
    baseFeePerGas: toHex(fees(chainKey).base),
    mixHash: blockHash(chainKey, `mix${number}`),
    gasLimit: toHex(30_000_000),
    gasUsed: "0x0",
    transactions: [],
  };
}
const asCall = (p) => ({ to: p.to, data: p.data ?? p.input ?? "0x", value: BigInt(p.value ?? 0) });
const rpcError = (code, message, data) => Object.assign(new Error(message), { code, ...(data ? { data } : {}) });

/** eth_simulateV1: the calls in order on a copy of the state, which is thrown away. */
function simulate(state, chainKey, [{ blockStateCalls }]) {
  const c = chainState(structuredClone(state), chainKey);
  return blockStateCalls.map((b, i) => ({
    ...block(chainKey, c.block + 1 + i),
    calls: (b.calls ?? []).map((call) => {
      const before = structuredClone(c);
      try {
        const r = run(c, chainKey, lc(call.from), asCall(call));
        return { status: "0x1", gasUsed: toHex(r.gas), returnData: r.returnData, logs: r.logs };
      } catch (err) {
        if (!(err instanceof Revert)) throw err;
        Object.assign(c, before);
        return { status: "0x0", gasUsed: "0x0", returnData: "0x", logs: [], error: { code: 3, message: err.message } };
      }
    }),
  }));
}

/** A signed transaction, applied. The same bytes sent twice are answered with the same hash and applied once. */
async function sendRaw(chainKey, raw) {
  const tx = parseTransaction(raw);
  const from = lc(await recoverTransactionAddress({ serializedTransaction: raw }));
  const hash = keccak256(raw);
  const spec = evmChain(chainKey);
  if (tx.chainId !== spec.chainId) throw rpcError(-32000, `wrong chain id: this practice chain is ${spec.chainId}`);
  return changeState((state) => {
    const c = chainState(state, chainKey);
    if (c.txs[hash]) return hash;
    const nonce = c.nonces[from] ?? 0;
    if ((tx.nonce ?? 0) !== nonce) throw rpcError(-32000, tx.nonce < nonce ? "nonce too low" : "nonce too high");
    const price = tx.maxFeePerGas ?? tx.gasPrice ?? 0n;
    const value = tx.value ?? 0n;
    const l1Fee = spec.l1FeeOracle ? PRACTICE_L1_FEE_WEI : 0n;
    if (get(c, NATIVE, from) < value + (tx.gas ?? 0n) * price + l1Fee) throw rpcError(-32000, "insufficient funds for gas * price + value");
    let status = "0x1";
    let used = GAS.native;
    let logs = [];
    const before = structuredClone(c);
    try {
      const r = run(c, chainKey, from, { to: tx.to, data: tx.data, value });
      used = r.gas;
      logs = r.logs.filter((l) => l.address !== NATIVE_PLACEHOLDER);
    } catch (err) {
      if (!(err instanceof Revert)) throw err;
      Object.assign(c, before);
      status = "0x0";
    }
    const effective = tx.gasPrice ?? fees(chainKey).base + fees(chainKey).tip;
    const paid = used * effective + l1Fee;
    const coin = get(c, NATIVE, from);
    set(c, NATIVE, from, coin > paid ? coin - paid : 0n);
    c.nonces[from] = nonce + 1;
    c.block += 1;
    const at = { blockNumber: toHex(c.block), blockHash: blockHash(chainKey, c.block), transactionIndex: "0x0" };
    c.txs[hash] = {
      receipt: {
        ...at,
        transactionHash: hash,
        from,
        to: tx.to ?? null,
        status,
        gasUsed: toHex(used),
        cumulativeGasUsed: toHex(used),
        effectiveGasPrice: toHex(effective),
        ...(spec.l1FeeOracle ? { l1Fee: toHex(l1Fee) } : {}),
        contractAddress: null,
        logsBloom: `0x${"0".repeat(512)}`,
        type: tx.type === "legacy" ? "0x0" : "0x2",
        logs: status === "0x1" ? logs.map((l, i) => ({ ...l, ...at, transactionHash: hash, logIndex: toHex(i), removed: false })) : [],
      },
      transaction: { ...at, hash, from, to: tx.to ?? null, nonce: toHex(nonce), input: tx.data ?? "0x", value: toHex(value), gas: toHex(tx.gas ?? 0n), chainId: toHex(spec.chainId), type: tx.type === "legacy" ? "0x0" : "0x2" },
    };
    return hash;
  });
}

/** One RPC request against the simulated chain. */
export async function practiceRequest(chainKey, { method, params = [] }) {
  const spec = evmChain(chainKey);
  if (method === "eth_chainId") return toHex(spec.chainId);
  if (method === "eth_sendRawTransaction") return sendRaw(chainKey, params[0]);
  const state = loadState();
  const c = chainState(state, chainKey);
  // The starting money is saved the first time it is seen, so that it is the same money the next command reads.
  if (owner() && !loadState().evm[chainKey]) changeState((s) => void chainState(s, chainKey));
  const answer = () => {
    const call = () => run(structuredClone(c), chainKey, lc(params[0].from ?? zeroAddress), asCall(params[0]));
    switch (method) {
      case "eth_blockNumber":
        return toHex(c.block);
      case "eth_getBlockByNumber":
        return block(chainKey, /^0x/.test(params[0]) ? Number(BigInt(params[0])) : c.block);
      case "eth_getBalance":
        return toHex(get(c, NATIVE, params[0]));
      case "eth_getTransactionCount":
        return toHex(c.nonces[lc(params[0])] ?? 0);
      case "eth_gasPrice":
        return toHex(fees(chainKey).base + fees(chainKey).tip);
      case "eth_maxPriorityFeePerGas":
        return toHex(fees(chainKey).tip);
      case "eth_call":
        return call().returnData;
      case "eth_estimateGas":
        return toHex(call().gas);
      case "eth_simulateV1":
        return simulate(state, chainKey, params);
      case "eth_getTransactionReceipt":
        return c.txs[params[0]]?.receipt ?? null;
      case "eth_getTransactionByHash":
        return c.txs[params[0]]?.transaction ?? null;
      case "eth_getCode":
        return tokensOf(spec).has(lc(params[0])) || feedsOf(spec).has(lc(params[0])) || lc(params[0]) === lc(spec.kyber?.router ?? "") ? "0x6001" : "0x";
      case "eth_getLogs":
        return [];
      default:
        throw rpcError(-32601, `${method} is not simulated in practice mode`);
    }
  };
  try {
    return answer();
  } catch (err) {
    if (err instanceof Revert) throw rpcError(3, `execution reverted: ${err.message}`);
    throw err;
  }
}

/** The viem transport src/rpc.js hands out in a practice folder. */
export const practiceTransport = (chainKey) => custom({ request: (req) => practiceRequest(chainKey, req) }, { retryCount: 0, key: "practice", name: "Practice (simulated)" });
