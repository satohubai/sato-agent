// For test clients whose "wallet" is a stand-in: what viem's prepare fills in, and a real signature with the test folder's own key, so
// the signer's check of the signed bytes applies to them as it does in use. Not a test file.

/** The fields a prepared transaction has that a stand-in would otherwise leave out. `tag` makes two clients' bytes differ. */
export const filled = (req, tag = 0) => ({ type: "eip1559", chainId: req.chain.id, gas: req.gas ?? 100_000n + BigInt(tag), maxFeePerGas: 0n, maxPriorityFeePerGas: 0n });

export async function realSign({ account: _account, chain, ...tx }) {
  const { evmAccount } = await import("../src/wallet.js");
  return evmAccount().signTransaction(tx, { serializer: chain?.serializers?.transaction });
}
