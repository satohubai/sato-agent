// The simulated Solana network of practice mode (docs/practice.md): the RPC methods a SOL or USDC send uses, answered in this
// process from play balances in the practice folder. No request leaves the computer. Any other token, and any other program,
// is answered as not there or as a failed transaction, never as a success.

import { createSolanaRpcFromTransport, getCompiledTransactionMessageDecoder, getSignatureFromTransaction, getTransactionDecoder, address } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { getChain } from "../chains.js";
import { paths, readJson } from "../store.js";
import { PRACTICE_START, changeState, loadState } from "./state.js";

const SYSTEM = "11111111111111111111111111111111";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const FEE = 5_000n;
const usdcMint = () => getChain("solana").stables.USDC.address ?? getChain("solana").stables.USDC.mint;
const ataOf = async (owner) => (await findAssociatedTokenPda({ owner: address(owner), mint: address(usdcMint()), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];

const me = () => readJson(paths.wallet())?.solana?.address ?? null;

/** The state, with the practice wallet's starting SOL and USDC in it. */
function seeded(state) {
  const s = (state.solana ??= { height: 1000, lamports: {}, usdc: {}, atas: {}, txs: {}, seeded: null });
  const wallet = me();
  if (wallet && s.seeded !== wallet) {
    s.seeded = wallet;
    s.lamports[wallet] = (BigInt(PRACTICE_START.native.SOL) * 1_000_000_000n).toString();
    s.usdc[wallet] = (BigInt(PRACTICE_START.stable) * 1_000_000n).toString();
  }
  return s;
}

/** Which wallet each token account the simulation knows belongs to. */
async function accountOwners(s) {
  const out = { ...s.atas };
  for (const owner of Object.keys(s.usdc)) out[await ataOf(owner)] = owner;
  return out;
}

const lamportsOf = (s, a) => BigInt(s.lamports[a] ?? "0");

/** Run a transaction on `s`, which it changes. Returns null, or why it fails (and then `s` must be thrown away). */
function apply(s, message, owners) {
  const keys = message.staticAccounts;
  const payer = keys[0];
  if (lamportsOf(s, payer) < FEE) return "InsufficientFundsForFee";
  s.lamports[payer] = (lamportsOf(s, payer) - FEE).toString();
  for (const ix of message.instructions) {
    const program = keys[ix.programAddressIndex];
    const accounts = (ix.accountIndices ?? []).map((i) => keys[i]);
    const data = Buffer.from(ix.data ?? []);
    if (program === ATA_PROGRAM) {
      const [from, ata, owner] = accounts;
      if (!owners[ata]) {
        owners[ata] = owner;
        s.atas[ata] = owner;
        if (lamportsOf(s, from) < 2_039_280n) return "InsufficientFundsForRent";
        s.lamports[from] = (lamportsOf(s, from) - 2_039_280n).toString();
      }
    } else if (program === SYSTEM && data.length === 12 && data.readUInt32LE(0) === 2) {
      const [from, to] = accounts;
      const units = data.readBigUInt64LE(4);
      if (lamportsOf(s, from) < units) return "InsufficientFunds";
      s.lamports[from] = (lamportsOf(s, from) - units).toString();
      s.lamports[to] = (lamportsOf(s, to) + units).toString();
    } else if (program === TOKEN_PROGRAM_ADDRESS && data[0] === 12) {
      const [source, mint, destination] = accounts;
      const [from, to] = [owners[source], owners[destination]];
      const units = data.readBigUInt64LE(1);
      if (mint !== usdcMint() || !from || !to || BigInt(s.usdc[from] ?? "0") < units) return "InsufficientFunds";
      s.usdc[from] = (BigInt(s.usdc[from]) - units).toString();
      s.usdc[to] = (BigInt(s.usdc[to] ?? "0") + units).toString();
    } else if (program !== "ComputeBudget111111111111111111111111111111" && program !== "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr") {
      return "this program is not simulated in practice mode";
    }
  }
  return null;
}

function decode(wire) {
  const tx = getTransactionDecoder().decode(Buffer.from(wire, "base64"));
  return { tx, message: getCompiledTransactionMessageDecoder().decode(tx.messageBytes) };
}

const account = (owner, lamports, space = 0) => ({ owner, lamports, data: ["", "base64"], executable: false, rentEpoch: 0, space });

async function answer(method, params = []) {
  const state = loadState();
  const fresh = state.solana?.seeded !== me();
  const s = seeded(state);
  if (fresh && me()) changeState((st) => void seeded(st));
  const context = { slot: s.height };
  const value = (v) => ({ context, value: v });
  switch (method) {
    case "getBalance":
      return value(Number(lamportsOf(s, params[0])));
    case "getMinimumBalanceForRentExemption":
      return Number(params[0] ?? 0) === 0 ? 890_880 : 2_039_280;
    case "getLatestBlockhash":
      return value({ blockhash: "11111111111111111111111111111112", lastValidBlockHeight: s.height + 150 });
    case "getBlockHeight":
      return s.height;
    case "getEpochInfo":
      return { epoch: 700, slotIndex: 0, slotsInEpoch: 432_000, absoluteSlot: s.height, blockHeight: s.height };
    case "isBlockhashValid":
      return value(true);
    case "getAccountInfo": {
      // The USDC mint itself, as a token library reads it before building a transfer: 82 bytes, 6 decimals, initialized.
      if (params[0] === usdcMint()) {
        const mint = Buffer.alloc(82);
        mint[44] = 6;
        mint[45] = 1;
        return value({ ...account(TOKEN_PROGRAM_ADDRESS, 1_461_600, 82), data: [mint.toString("base64"), "base64"] });
      }
      const owners = await accountOwners(s);
      if (owners[params[0]]) return value(account(TOKEN_PROGRAM_ADDRESS, 2_039_280, 165));
      const lamports = lamportsOf(s, params[0]);
      return value(lamports > 0n ? account(SYSTEM, Number(lamports)) : null);
    }
    case "getTokenAccountsByOwner": {
      const [owner, filter] = params;
      if (filter?.mint !== usdcMint() || s.usdc[owner] === undefined) return value([]);
      const tokenAmount = { amount: s.usdc[owner], decimals: 6, uiAmountString: String(Number(s.usdc[owner]) / 1e6) };
      return value([{ pubkey: await ataOf(owner), account: { ...account(TOKEN_PROGRAM_ADDRESS, 2_039_280, 165), data: { program: "spl-token", parsed: { type: "account", info: { mint: usdcMint(), owner, tokenAmount } }, space: 165 } } }]);
    }
    case "simulateTransaction": {
      const copy = structuredClone(s);
      const err = apply(copy, decode(params[0]).message, await accountOwners(copy));
      return value({ err, logs: [], unitsConsumed: 450 });
    }
    case "sendTransaction": {
      const { tx, message } = decode(params[0]);
      const signature = getSignatureFromTransaction(tx);
      const owners = await accountOwners(s);
      return changeState((st) => {
        const real = seeded(st);
        if (real.txs[signature]) return signature;
        const copy = structuredClone(real);
        const err = apply(copy, message, owners);
        if (err) throw Object.assign(new Error(`Transaction simulation failed: ${err} (preflight)`), { code: -32002 });
        copy.height += 1;
        copy.txs[signature] = { slot: copy.height };
        st.solana = copy;
        return signature;
      });
    }
    case "getSignatureStatuses":
      return value(params[0].map((sig) => (s.txs[sig] ? { slot: s.txs[sig].slot, confirmations: null, err: null, confirmationStatus: "finalized" } : null)));
    case "getSignaturesForAddress":
      return [];
    case "getTransaction":
      return null;
    default:
      throw Object.assign(new Error(`${method} is not simulated in practice mode`), { code: -32601 });
  }
}

/** One JSON-RPC request, answered here. */
export async function practiceSolanaAnswer(payload) {
  try {
    return { jsonrpc: "2.0", id: payload.id, result: await answer(payload.method, payload.params) };
  } catch (err) {
    return { jsonrpc: "2.0", id: payload.id, error: { code: typeof err.code === "number" ? err.code : -32000, message: String(err.message) } };
  }
}

/** The client src/solana.js hands out in a practice folder. */
export const practiceSolanaRpc = () => createSolanaRpcFromTransport(async ({ payload }) => practiceSolanaAnswer(payload));
