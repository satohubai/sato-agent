// The one router call the kit reads, on its own so the signer's check (src/signers/purposes.js) can read it without loading the swap.
// src/swap/evm.js exports both again.
//
// Source: MetaAggregationRouterV2 at KYBER_ROUTER_BASE, verified on Sourcify (Base, full match, 2024-08-08):
// swap(SwapExecutionParams) = selector 0xe21fd0e9, with
// SwapExecutionParams { callTarget, approveTarget, targetData, SwapDescriptionV2 desc, clientData } and
// SwapDescriptionV2 { srcToken, dstToken, srcReceivers[], srcAmounts[], feeReceivers[], feeAmounts[], dstReceiver,
// amount, minReturnAmount, flags, permit }. A selector this kit does not decode is refused.
export const KYBER_SWAP_SELECTOR = "0xe21fd0e9";
export const KYBER_ROUTER_ABI = Object.freeze([
  {
    type: "function",
    name: "swap",
    stateMutability: "payable",
    inputs: [
      {
        name: "execution",
        type: "tuple",
        components: [
          { name: "callTarget", type: "address" },
          { name: "approveTarget", type: "address" },
          { name: "targetData", type: "bytes" },
          {
            name: "desc",
            type: "tuple",
            components: [
              { name: "srcToken", type: "address" },
              { name: "dstToken", type: "address" },
              { name: "srcReceivers", type: "address[]" },
              { name: "srcAmounts", type: "uint256[]" },
              { name: "feeReceivers", type: "address[]" },
              { name: "feeAmounts", type: "uint256[]" },
              { name: "dstReceiver", type: "address" },
              { name: "amount", type: "uint256" },
              { name: "minReturnAmount", type: "uint256" },
              { name: "flags", type: "uint256" },
              { name: "permit", type: "bytes" },
            ],
          },
          { name: "clientData", type: "bytes" },
        ],
      },
    ],
    outputs: [
      { name: "returnAmount", type: "uint256" },
      { name: "gasUsed", type: "uint256" },
    ],
  },
]);
