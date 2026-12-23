// A client with nothing that varies (a test key of one repeated byte, a fixed nonce, gas and fees), for comparing the bytes
// src/base.js signs with the ones in test/sign-goldens.json. The goldens were written by calling `signAndSend` with these same
// calls before each step was moved to the signer. Not a test file.

import { createWalletClient, custom, encodeFunctionData, erc20Abi, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { KYBER_ROUTER_ABI } from "../src/swap/kyber-abi.js";

export const KEY = `0x${"11".repeat(32)}`;
export const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const ROUTER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
export const DLN = "0xeF4fB24aD0916217251F553c0596F8Edc630EB66";
export const PAYEE = "0x2222222222222222222222222222222222222222";

export const approveData = (spender, units) => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, units] });
export const transferData = (to, units) => encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, units] });

/** The router's `swap` call as far as the signer reads it: what is sold, what comes back (PAYEE stands for a token) and who gets it. */
export const kyberData = (srcToken, amount, desc = {}) =>
  encodeFunctionData({
    abi: KYBER_ROUTER_ABI,
    functionName: "swap",
    args: [{ callTarget: PAYEE, approveTarget: PAYEE, targetData: "0x", desc: { srcToken, dstToken: PAYEE, srcReceivers: [], srcAmounts: [], feeReceivers: [], feeAmounts: [], dstReceiver: privateKeyToAccount(KEY).address, amount, minReturnAmount: 1n, flags: 0n, permit: "0x", ...desc }, clientData: "0x" }],
  });

/** { client, sent }: what was broadcast is kept in `sent`. */
export function goldenClient() {
  const account = privateKeyToAccount(KEY);
  const wallet = createWalletClient({ account, chain: base, transport: custom({ request: async () => "0x2105" }) });
  const sent = [];
  wallet.prepareTransactionRequest = async (req) => ({
    type: "eip1559",
    chainId: base.id,
    to: req.to,
    ...(req.data !== undefined ? { data: req.data } : {}),
    value: req.value,
    gas: req.gas ?? 100_000n,
    nonce: req.nonce ?? 7,
    maxFeePerGas: 1_000_000n,
    maxPriorityFeePerGas: 100_000n,
  });
  const receipt = async () => ({ status: "success", transactionHash: keccak256(sent.at(-1)), logs: [] });
  const pub = {
    getBalance: async () => 10n ** 24n,
    sendRawTransaction: async ({ serializedTransaction }) => void sent.push(serializedTransaction),
    waitForTransactionReceipt: receipt,
    getTransactionReceipt: receipt,
  };
  return { client: { account, wallet, pub, chainKey: "base" }, sent };
}
