// The chain registry: the ONE place a chain's facts live. Every other module reads a chain
// from here by its key ("base", "solana"), so adding an EVM chain is one entry below plus its
// tests, and no other source file names a chain id, a token address, an explorer or an RPC.
//
// The key is also what the owner and the agent say: `--chain base`, the policy's `chains`, the
// ledger's `chain` field, the Hub request's chain. The wallet's address for every EVM chain is
// the same key's address, kept under `addresses().base` (a wallet file and a JSON output that
// older versions already write).
//
// Facts here are PINS. They are checked into the repo with where they came from, and the kit
// refuses a transaction, a router or an executor that does not match them. A value for a new
// chain is read from the chain itself or the project's own docs and observed live, never
// copied from another chain's entry.

import { arbitrum, base, bsc, mainnet, optimism, polygon } from "viem/chains";

// STABLECOINS A SEND COUNTS 1:1 (owner ruling 2026-10-12: "stables 1:1"). Besides the chain's own `stables` (the ones the kit pays and swaps
// against), a send of any of these counts its amount as dollars, decimals-aware. Each entry is pinned: the symbol and decimals were read
// from the chain (2026-10-12; `test/send-asset-stables-live.test.js` re-reads them with SATO_AGENT_LIVE_READ=1) and the address is the one the
// issuer or the chain's explorer publishes. The kit refuses a token at one of these addresses whose chain-read decimals differ.
// Nothing else counts 1:1. A chain's pinned wrapped BTC (`wrappedBtc`, below: cbBTC or BTCB; never WBTC) is priced from Chainlink's BTC/USD feed; any other token
// (a wrapped BTC that is not pinned on that chain included) is unpriced and counts $0.
//   USDbC (Base)        Coinbase's bridged USDC: basescan.org/token/0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA
//   DAI / USDS           Sky (MakerDAO): the issuer's per-chain list, docs.sky.money/developers/deployments (Base, Arbitrum)
//   USDT (Base)          the Base bridge's USDT (an L2StandardERC20: l1Token() is Ethereum's USDT 0xdAC1…1ec7, l2Bridge() is the OP
//                        StandardBridge predeploy; read 2026-10-12). Not issued by Tether on Base: it is the bridge's token, 1:1 with L1 USDT
//   USDC.e (Arbitrum)    Arbitrum's bridged USDC (symbol "USDC" on chain): docs.arbitrum.io/for-devs/dev-tools-and-resources/chain-info
//   USDC.e, DAI (Polygon)  the long-published PoS-bridge tokens: polygonscan.com/token/0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174 (not
//                        re-read from the chain 2026-10-12: no Polygon endpoint answered from the research Mac)
//   BUSD, DAI (BNB Chain)   Binance-Peg tokens (bscscan.com token pages). BUSD is no longer issued by Paxos; the pegged token
//                        remains on chain and is counted 1:1 here as a stablecoin like any other listed
//   FDUSD, USD1 (BNB Chain)  issued by First Digital and World Liberty Financial respectively; their published BSC addresses
//   USDT (Solana)        tether.to/en/supported-protocols; Token program, 6 decimals
//   PYUSD (Solana)       developer.paypal.com/docs/pyusd; Token-2022, 6 decimals
const stable = (symbol, address, decimals) => ({ symbol, address, decimals });

// WRAPPED BTC (owner rulings 2026-12-20): cbBTC and BTCB, where pinned below, are major assets like ETH and SOL. Each is priced from
// Chainlink's BTC/USD feed (1:1 with BTC: one that trades away from BTC is held to the feed's tolerance on a swap and refused beyond it), so a
// swap sizes from the BTC price and a send counts real dollars against the owner's limits. It is a major for sizing, the limits and the fee
// TIER only, never a fee asset: Sato Hub's fee is always taken on the other leg (USDC, the native coin, its wrapped form), and a wrapped BTC
// against a long-tail token is refused (there would be no other leg to take the fee on). Each pin was read 2026-12-20 from the chain (symbol
// and decimals by eth_call / getAccountInfo; `test/wrapped-btc-live.test.js` re-reads them with SATO_AGENT_LIVE_READ=1) and from the source
// named; the kit refuses a token at one of these addresses whose chain-read decimals (and, on Solana, token program) differ from the pin.
// WBTC is deliberately NOT pinned on any chain (owner ruling 2026-12-20: "BTC should have different BPS than WBTC - there is a premium to
// trade WBTC since its on ETH. It should still incur the standard 75 bps"): WBTC stays an ordinary token everywhere, unpriced here and charged
// the token tier, which is what Sato Hub discloses for it. Any other wrapped BTC that is not pinned on a chain is an ordinary token there too.
//   cbBTC (Base)      Coinbase's own page, coinbase.com/cbbtc (FAQ address table: Base 0xcbB7…33Bf); chain: symbol "cbBTC", 8 decimals
//   cbBTC (Arbitrum)  the same Coinbase table (Arbitrum: the same address as on Base); chain: symbol "cbBTC", 8 decimals, and the contract's
//                     code is byte-identical to Base's cbBTC
//   cbBTC (Solana)    the same Coinbase table (Solana: the cbbtcf3…iMij mint below); chain: Token program, 8 decimals, mint and freeze authority
//                     held by the issuer (as Circle holds USDC's)
//   BTCB (BNB Chain)  Binance's BTC-pegged token: BNB Chain's own BTCB guide (bnbchain.org/en/blog/btcb-on-binance-smart-chain-101) names
//                     it "the official and unique address of BTCB on BSC"; not re-read on binance.com. Chain: name "BTCB Token", symbol "BTCB",
//                     18 decimals (NOT 8). Not a stablecoin.
const wrappedBtc = (symbol, name, address, decimals) => ({ symbol, name, address, decimals, oracle: "BTC" });

/** The placeholder KyberSwap (and Sato Hub's gate) use for a chain's native coin. */
export const NATIVE_PLACEHOLDER = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const OP_GAS_PRICE_ORACLE = "0x420000000000000000000000000000000000000F";

// The entries are frozen so no module can change a pin at run time. viem's own chain object is left alone: it belongs to viem.
const deepFreeze = (o) => {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const [k, v] of Object.entries(o)) if (k !== "viem") deepFreeze(v);
  }
  return o;
};

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

// Pins KyberSwap and the ERC-8004 project publish ONE address for on every EVM chain they serve. Each chain below still lists them in
// its own entry, and each was re-observed per chain (2026-10-12, SPIKES.md section 2 and 3): 28 of 28 live builds named this router and
// executor on BNB, Arbitrum and Polygon; the router's source is published on Sourcify on each; the executor's runtime code is identical on all.
const KYBER_ROUTER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
const KYBER_EXECUTOR = "0x8F10B468b06c6FD214B65F87778827F7D113f996";
const ERC8004_REGISTRY = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";
// deBridge DLN's source contract (a proxy; Sourcify exact match on Base for the implementation), the same address on every EVM chain here
// (Base, BNB Chain, Arbitrum and Polygon read 2026-10-16; Ethereum and Optimism read 2026-12-27). `sourceSupported`: whether the kit builds a bridge FROM that chain. BNB Chain is not: deBridge sends every BNB-source order
// through a forwarder (0x663D…C251, selector 0x4d8160ba) whose code is not verified, so the kit does not read it yet and refuses it.
// deBridge numbers the EVM chains by their chain id and Solana 7565164 (a number of deBridge's own).
const DLN_SOURCE = "0xeF4fB24aD0916217251F553c0596F8Edc630EB66";
const DEBRIDGE_SOLANA_CHAIN_ID = 7565164;

const REGISTRY = deepFreeze({
  base: {
    key: "base",
    label: "Base",
    kind: "evm",
    viem: base,
    chainId: 8453,
    caip2: "eip155:8453",
    /** How Sato Hub's swap tool names the chain (`chain_in` / `chain_out`). */
    hubName: "Base",
    /** The environment variable an owner sets to use their own RPC, and the public ones used otherwise (first is the default). */
    rpcEnv: "SATO_AGENT_BASE_RPC",
    rpcDefaults: ["https://mainnet.base.org"],
    explorer: { url: "https://basescan.org", tx: "/tx/", address: "/address/" },
    native: { symbol: "ETH", name: "Ether", decimals: 18, oracle: "ETH" },
    wrappedNative: { symbol: "WETH", name: "Wrapped Ether", address: "0x4200000000000000000000000000000000000006", decimals: 18 },
    /** Stablecoins the kit sends, pays and treats as a "stable" in the fee tier. `eip3009`: can be paid by a signed authorization (x402). */
    stables: { USDC: { symbol: "USDC", name: "USD Coin", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, eip3009: true } },
    /** The stable a send / pay / checkout uses when the owner names none. */
    defaultStable: "USDC",
    otherStables: [
      stable("USDbC", "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA", 6),
      stable("DAI", "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb", 18),
      stable("USDT", "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", 6),
      stable("USDS", "0x820C137fa70C8691f0e44Dc420a5e53c168921Dc", 18),
    ],
    wrappedBtc: [wrappedBtc("cbBTC", "Coinbase Wrapped BTC", "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", 8)],
    chainlink: {
      // ETH/USD on Base. Heartbeat 20 min, deviation 0.15%.
      native: { address: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70", maxAgeS: 2 * 3600, tolerancePct: 3 },
      // Feeds Chainlink publishes on this chain for assets that live elsewhere. SOL/USD: heartbeat 24 h, deviation 0.5%.
      // BTC/USD (the standard proxy, like the ETH and SOL ones above; read 2026-12-20: description "BTC / USD", 8 decimals, 40 rounds with a
      // longest gap of 1201 s, so a 20-minute heartbeat; Chainlink lists Base BTC/USD at 1200 s / 0.1%). Also prices Solana's cbBTC.
      other: {
        SOL: { address: "0x975043adBb80fc32276CbF9Bbcfd4A601a12462D", maxAgeS: 26 * 3600, tolerancePct: 5 },
        BTC: { address: "0x64c911996D3c6aC71f9b455B1E8E7266BcbD848F", maxAgeS: 2 * 3600, tolerancePct: 3 },
      },
    },
    kyber: {
      slug: "base",
      /** MetaAggregationRouterV2, read from Kyber's own API (routerAddress) and checked onchain. */
      router: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5",
      /** The only `callTarget` accepted (seen on every live build). */
      executor: "0x8F10B468b06c6FD214B65F87778827F7D113f996",
    },
    /** ERC-8004 IdentityRegistry (github.com/erc-8004/erc-8004-contracts). */
    erc8004Registry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
    dln: { source: DLN_SOURCE, sourceSupported: true },
    debridgeChainId: 8453,
    x402: { v1Name: "base", caip2: "eip155:8453" },
    /** What the kit's own eth_simulateV1 needs to look like this chain: block time, and the tip used when the node cannot say. */
    simulation: { blockTimeS: 2, tipFallbackWei: 1_000_000n, prevRandao: true, timedBlocks: true, zeroBaseFee: false, swapGas: 2_000_000n, swapGasMax: 8_000_000n, maxGas: 4_000_000n, exactGasEstimate: false },
    // Base is an OP-stack chain: a transaction also pays a fee for posting its data to Ethereum, which the node adds to the cost it checks the
    // balance against and which neither the gas price nor eth_simulateV1 shows. A native `send --amount all` keeps this pad on top of its
    // gas reserve: 0.00005 ETH. Measured 2026-10-12 with GasPriceOracle.getL1Fee (0x4200…000F) for a 112-byte transfer: 644,950,146 wei, so the pad
    // is far above what a transfer pays there and still covers a spike in Ethereum's gas price.
    sendReserve: { l1DataWei: 50_000_000_000_000n },
    // The OP stack's GasPriceOracle predeploy: getL1Fee quotes the L1 data fee the network fee estimate and cap add (src/gas.js).
    l1FeeOracle: OP_GAS_PRICE_ORACLE,
    // amazon: Crossmint orders (dark until switched on); giftcards: Bitrefill's agent API takes this chain.
    features: { send: true, swap: true, x402: true, giftcards: true, register: true, checkout: true, amazon: true },
  },
  bnb: {
    key: "bnb",
    label: "BNB Chain",
    kind: "evm",
    viem: bsc,
    chainId: 56,
    caip2: "eip155:56",
    hubName: "BNB Chain",
    // The public endpoints that answered eth_simulateV1 on 2026-10-12 (SPIKES.md section 1). dataseed rate-limits after about ten quick
    // calls, so a call that is turned away moves to the next one (src/rpc.js). An owner's own endpoint replaces the list.
    rpcEnv: "SATO_AGENT_BNB_RPC",
    rpcDefaults: ["https://bsc-dataseed.bnbchain.org", "https://bsc-dataseed1.defibit.io", "https://bsc-dataseed1.ninicoin.io", "https://bsc.drpc.org"],
    explorer: { url: "https://bscscan.com", tx: "/tx/", address: "/address/" },
    native: { symbol: "BNB", name: "BNB", decimals: 18, oracle: "BNB" },
    wrappedNative: { symbol: "WBNB", name: "Wrapped BNB", address: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", decimals: 18 },
    // BOTH stablecoins have 18 decimals here (everywhere else 6). Neither is Circle's: the USDC is Binance-Peg, no EIP-3009, so no x402.
    // Neither needs approve(0) first (the verified USDT source sets the allowance directly).
    stables: {
      USDT: { symbol: "USDT", name: "Tether USD", address: "0x55d398326f99059fF775485246999027B3197955", decimals: 18, eip3009: false },
      USDC: { symbol: "USDC", name: "USD Coin", address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", decimals: 18, eip3009: false },
    },
    defaultStable: "USDT",
    otherStables: [
      stable("BUSD", "0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56", 18),
      stable("FDUSD", "0xc5f0f7b66764F6ec8C8Dff7BA683102295E16409", 18),
      stable("DAI", "0x1AF3F329e8BE154074D8769D1FFa4eE058B1DBc3", 18),
      stable("USD1", "0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d", 18),
    ],
    wrappedBtc: [wrappedBtc("BTCB", "BTCB Token", "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c", 18)],
    chainlink: {
      // BNB/USD: heartbeat 27 s, deviation 0.1%, rounds about every 33 s. Five minutes without an update is stale.
      native: { address: "0x0567F2323251f0Aab15c8dFb1967E4e8A7D42aeE", maxAgeS: 300, tolerancePct: 3 },
      // BTC/USD: Chainlink lists heartbeat 60 s, deviation 0.1% (path btc-usd); read 2026-12-20: "BTC / USD", 8 decimals, longest gap 70 s in 30 rounds.
      other: { BTC: { address: "0x264990fbd0A4796A3E3d8E37C4d5F87a3aCa5Ebf", maxAgeS: 300, tolerancePct: 3 } },
    },
    kyber: { slug: "bsc", router: KYBER_ROUTER, executor: KYBER_EXECUTOR },
    erc8004Registry: ERC8004_REGISTRY,
    dln: { source: DLN_SOURCE, sourceSupported: false },
    debridgeChainId: 56,
    // No x402 here (owner ruling): no general facilitator, and Binance-Peg USDC cannot sign an EIP-3009 authorization.
    x402: { v1Name: null, caip2: "eip155:56" },
    // Blocks come every 0.45 s, so a +1 block / +2 s override is refused (-38020); the latest block's baseFeePerGas is 0 (legacy gas
    // pricing, 0.05 gwei) and its mixHash is zero.
    simulation: { blockTimeS: 1, tipFallbackWei: 50_000_000n, prevRandao: false, timedBlocks: false, zeroBaseFee: true, swapGas: 2_000_000n, swapGasMax: 8_000_000n, maxGas: 4_000_000n, exactGasEstimate: false },
    features: { send: true, swap: true, x402: false, giftcards: false, register: true, checkout: true, amazon: false },
  },
  arbitrum: {
    key: "arbitrum",
    label: "Arbitrum",
    kind: "evm",
    viem: arbitrum,
    chainId: 42161,
    caip2: "eip155:42161",
    hubName: "Arbitrum",
    rpcEnv: "SATO_AGENT_ARBITRUM_RPC",
    rpcDefaults: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com", "https://arbitrum.drpc.org"],
    explorer: { url: "https://arbiscan.io", tx: "/tx/", address: "/address/" },
    native: { symbol: "ETH", name: "Ether", decimals: 18, oracle: "ETH" },
    wrappedNative: { symbol: "WETH", name: "Wrapped Ether", address: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", decimals: 18 },
    // Native Circle USDC is the default. USDT here is USDT0 (symbol "USD₮0" on chain; typed USDT). The bridged USDC.e is NOT listed:
    // it is not Circle's, and the kit never treats it as the stable.
    stables: {
      USDC: { symbol: "USDC", name: "USD Coin", address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", decimals: 6, eip3009: true },
      USDT: { symbol: "USDT", name: "Tether USD (USDT0)", address: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", decimals: 6, eip3009: true },
    },
    defaultStable: "USDC",
    otherStables: [
      stable("USDC.e", "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8", 6),
      stable("DAI", "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1", 18),
      stable("USDS", "0x6491c05A82219b8D1479057361ff1654749b876b", 18),
    ],
    wrappedBtc: [wrappedBtc("cbBTC", "Coinbase Wrapped BTC", "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", 8)],
    chainlink: {
      // ETH/USD: heartbeat 1755 s (29 min), deviation 0.05%. Two hours matches Base's ETH feed.
      native: { address: "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612", maxAgeS: 2 * 3600, tolerancePct: 3 },
      // BTC/USD: Chainlink lists heartbeat 1755 s, deviation 0.05% (path btc-usd); read 2026-12-20: "BTC / USD", 8 decimals. The sequencer check below applies.
      other: { BTC: { address: "0x6ce185860a4963106506C203335A2910413708e9", maxAgeS: 2 * 3600, tolerancePct: 3 } },
      // L2 Sequencer Uptime feed (Chainlink's guidance for L2 prices): an answer of 1 is "down", and for graceS after it comes back up
      // the price is not trusted. Read before every price on this chain.
      sequencer: { address: "0xFdB631F5EE196F0ed6FAa767959853A9F217697D", graceS: 3600 },
    },
    kyber: { slug: "arbitrum", router: KYBER_ROUTER, executor: KYBER_EXECUTOR },
    erc8004Registry: ERC8004_REGISTRY,
    dln: { source: DLN_SOURCE, sourceSupported: true },
    debridgeChainId: 42161,
    x402: { v1Name: "arbitrum", caip2: "eip155:42161" },
    // Blocks of 0.25 to 0.3 s: block-number / time overrides fail here too. Base fee 0.02 gwei, tip 0.
    // exactGasEstimate: an Arbitrum transaction's gas includes the cost of posting its data to Ethereum, which eth_simulateV1's gasUsed
    // does not show, so a limit taken from the simulation alone can be short. Every transaction the kit signs here carries
    // max(the simulation-based limit, eth_estimateGas for that exact transaction), and one the node will not estimate is not signed.
    // swapGasMax (every chain): the most gas a swap is simulated with, and the most the kit's own limit for it comes to (a node's estimate
    // can be higher; here it is held to maxGas). Larger trades split over more pools: routes needing 2 to 5M gas are normal on Base, BNB
    // Chain, Arbitrum and Optimism. A swap that needs more than this in the simulation is refused.
    // maxGas: the most a node's own estimate may name here; one above it (a broken or hostile node) is refused, not signed.
    simulation: { blockTimeS: 1, tipFallbackWei: 0n, prevRandao: false, timedBlocks: false, zeroBaseFee: false, swapGas: 2_000_000n, swapGasMax: 8_000_000n, maxGas: 10_000_000n, exactGasEstimate: true },
    // `send --amount all` of the native coin keeps a gas reserve. Here the data-posting cost to Ethereum moves with Ethereum's own gas
    // price between the estimate and the signing, so the reserve carries this fixed pad on top of the node's exact estimate: 0.00005 ETH.
    sendReserve: { l1DataWei: 50_000_000_000_000n },
    features: { send: true, swap: true, x402: true, giftcards: true, register: true, checkout: true, amazon: false },
  },
  polygon: {
    key: "polygon",
    label: "Polygon",
    kind: "evm",
    viem: polygon,
    chainId: 137,
    caip2: "eip155:137",
    hubName: "Polygon",
    // Probed read-only from the owner's Mac, 2026-10-19 (eth_blockNumber, eth_call latest and 20M blocks back, eth_getLogs, eth_simulateV1,
    // 40 calls at 5 a second), the failover below keeps the rest:
    //   rpc.sentio.xyz/matic         keyless; every method incl. eth_simulateV1; 40/40 at 5 a second; eth_call 20M blocks back; getLogs capped at 1000 blocks.
    //   polygon-bor.publicnode.com   keyless; every method incl. eth_simulateV1; 40/40; eth_call far back needs a token ("Archive requests require a personal token", moves on).
    //   137.rpc.thirdweb.com         keyless; every method incl. eth_simulateV1 and deep eth_call; 40/40, but slow (about 0.7 s a call).
    //   polygon.api.onfinality.io    answers eth_simulateV1 but rate-limits (-32029) after about one call a second.
    //   api.zan.top/polygon-mainnet  answers eth_simulateV1; blocks eth_call and eth_getLogs without an account ("cu limit exceeded") and 5 a second.
    //   polygon-bor-rpc.publicnode.com, polygon.drpc.org, 1rpc.io/matic: failed their TLS handshake from that Mac (ERR_SSL_WRONG_VERSION_NUMBER,
    //   a path problem there; other hosts of the same CDN worked), so they come last: they may well work elsewhere, and the list moves on from a
    //   failure. 1rpc.io/matic once relayed an eth_call to a paid x402 upstream ("Payment required"), so it stays last.
    // Dropped: polygon-rpc.com (2026-10-15: "API key disabled / tenant disabled"). Swaps need eth_simulateV1 and refuse without it, so an
    // endpoint of the owner's own (SATO_AGENT_POLYGON_RPC) is still the dependable route. The one that last worked is tried first next time.
    rpcEnv: "SATO_AGENT_POLYGON_RPC",
    rpcDefaults: ["https://rpc.sentio.xyz/matic", "https://polygon-bor.publicnode.com", "https://137.rpc.thirdweb.com", "https://polygon.api.onfinality.io/public", "https://api.zan.top/polygon-mainnet", "https://polygon-bor-rpc.publicnode.com", "https://polygon.drpc.org", "https://1rpc.io/matic"],
    explorer: { url: "https://polygonscan.com", tx: "/tx/", address: "/address/" },
    native: { symbol: "POL", name: "Polygon Ecosystem Token", decimals: 18, oracle: "POL" },
    // POL also answers at this token-style address (the chain's own MRC20 contract): naming it means the native coin, never a token.
    nativeTokenAlias: "0x0000000000000000000000000000000000001010",
    wrappedNative: { symbol: "WPOL", name: "Wrapped Polygon Ecosystem Token", address: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270", decimals: 18 },
    // Native Circle USDC is the default; USDC.e (0x2791…4174, bridged) is never the stable. USDT is USDT0: no EIP-3009 here.
    stables: {
      USDC: { symbol: "USDC", name: "USD Coin", address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", decimals: 6, eip3009: true },
      USDT: { symbol: "USDT", name: "Tether USD (USDT0)", address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", decimals: 6, eip3009: false },
    },
    defaultStable: "USDC",
    otherStables: [
      stable("USDC.e", "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174", 6),
      stable("DAI", "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063", 18),
    ],
    chainlink: {
      // The POL price is Chainlink's MATIC/USD feed (no separate POL/USD): heartbeat 27 s, deviation 0.25%. POL is thinner than ETH, so
      // the quote may sit 5% from the feed.
      native: { address: "0xAB594600376Ec9fD91F8e885dADF0CE036862dE0", maxAgeS: 300, tolerancePct: 5 },
      other: {},
    },
    kyber: { slug: "polygon", router: KYBER_ROUTER, executor: KYBER_EXECUTOR },
    erc8004Registry: ERC8004_REGISTRY,
    dln: { source: DLN_SOURCE, sourceSupported: true },
    debridgeChainId: 137,
    x402: { v1Name: "polygon", caip2: "eip155:137" },
    // Blocks of about 1.5 s on load-balanced nodes that lag: overrides fail (-38020). Base fee about 248 gwei, tip about 30 gwei.
    // swapGas: what a swap is first simulated with. A recorded Polygon route (selling AAVE) used 2.52M gas, so it starts higher here.
    simulation: { blockTimeS: 2, tipFallbackWei: 30_000_000_000n, prevRandao: false, timedBlocks: false, zeroBaseFee: false, swapGas: 5_000_000n, swapGasMax: 8_000_000n, maxGas: 10_000_000n, exactGasEstimate: false },
    features: { send: true, swap: true, x402: true, giftcards: true, register: true, checkout: true, amazon: false },
  },
  // Ethereum mainnet and Optimism: balances, send, fund, overview, report, practice and (since v0.7.3) swaps and bridges. The rest is off, each with
  // its reason in src/coverage/chains.js, and the pins it would need are declared absent below (`absent`). Token sources, read 2026-12-23:
  //   USDC   Circle's address page, developers.circle.com/stablecoins/usdc-contract-addresses (Ethereum and OP Mainnet)
  //   USDT   Ethereum: Tether's address page, tether.to/en/supported-protocols. Optimism: USDT0, the address Sato Hub's swap service
  //          pins (2026-12-27); that page does not list it
  // Swaps (2026-12-27): KyberSwap's one router and executor, as pinned on the other EVM chains, under the slugs Sato Hub's router uses.
  // A build on these two chains has not been observed; one that names another contract is refused, not signed.
  //   WETH   the chain's own wrapped-ether contract; symbol and 18 decimals read from the chain (also static.optimism.io's token list)
  //   USDC.e the bridged token on Optimism, from the chain operator's list (static.optimism.io/optimism.tokenlist.json). NOT Circle's:
  //          it is never the chain's USDC; a send of it counts 1:1 against the limits like Arbitrum's USDC.e
  // Symbols and decimals of every address were also read from the chain (eth_call) the same day. Chainlink feeds: the proxy addresses in
  // Chainlink's reference data directory, each read back ("ETH / USD", 8 decimals); the sequencer uptime feed from
  // docs.chain.link/data-feeds/l2-sequencer-feeds. No wrapped BTC is pinned on either (its issuer's page could not be read).
  ethereum: {
    key: "ethereum",
    label: "Ethereum",
    kind: "evm",
    viem: mainnet,
    chainId: 1,
    caip2: "eip155:1",
    hubName: "Ethereum",
    // publicnode answered eth_simulateV1 on 2026-12-23; drpc could not be reached from the research Mac (docs/chains.md).
    rpcEnv: "SATO_AGENT_ETHEREUM_RPC",
    rpcDefaults: ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"],
    explorer: { url: "https://etherscan.io", tx: "/tx/", address: "/address/" },
    native: { symbol: "ETH", name: "Ether", decimals: 18, oracle: "ETH" },
    wrappedNative: { symbol: "WETH", name: "Wrapped Ether", address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", decimals: 18 },
    // USDT here is the original Tether contract: transfer and approve return nothing, and approve refuses to change a non-zero allowance
    // to another non-zero amount (`approveZeroFirst`). The kit's send reads an empty return as done. A swap FROM this token writes the
    // zero first when an older approval is open (src/swap/evm.js). The bridge never approves it: a bridge moves USDC or the coin
    // (src/bridge/run.js), and a load check below holds that.
    stables: {
      USDC: { symbol: "USDC", name: "USD Coin", address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6, eip3009: true },
      USDT: { symbol: "USDT", name: "Tether USD", address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", decimals: 6, eip3009: false, approveZeroFirst: true },
    },
    defaultStable: "USDC",
    otherStables: [],
    wrappedBtc: [],
    chainlink: {
      // ETH/USD: heartbeat 1 h, deviation 0.5%.
      native: { address: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419", maxAgeS: 2 * 3600, tolerancePct: 3 },
      other: {},
    },
    kyber: { slug: "ethereum", router: KYBER_ROUTER, executor: KYBER_EXECUTOR },
    dln: { source: DLN_SOURCE, sourceSupported: true },
    debridgeChainId: 1,
    x402: { v1Name: null, caip2: "eip155:1" },
    absent: {
      erc8004Registry: "agent registration is not switched on for this chain",
    },
    simulation: { blockTimeS: 12, tipFallbackWei: 100_000_000n, prevRandao: true, timedBlocks: false, zeroBaseFee: false, swapGas: 2_000_000n, swapGasMax: 8_000_000n, maxGas: 4_000_000n, exactGasEstimate: false },
    features: { send: true, swap: true, x402: false, giftcards: false, register: false, checkout: false, amazon: false },
  },
  optimism: {
    key: "optimism",
    label: "Optimism",
    kind: "evm",
    viem: optimism,
    chainId: 10,
    caip2: "eip155:10",
    hubName: "Optimism",
    // All three answered eth_simulateV1 on 2026-12-23. mainnet.optimism.io is rate limited ("not for production", docs.optimism.io).
    rpcEnv: "SATO_AGENT_OPTIMISM_RPC",
    rpcDefaults: ["https://optimism-rpc.publicnode.com", "https://mainnet.optimism.io", "https://optimism.drpc.org"],
    explorer: { url: "https://optimistic.etherscan.io", tx: "/tx/", address: "/address/" },
    native: { symbol: "ETH", name: "Ether", decimals: 18, oracle: "ETH" },
    wrappedNative: { symbol: "WETH", name: "Wrapped Ether", address: "0x4200000000000000000000000000000000000006", decimals: 18 },
    // USDT here is USDT0, as on Arbitrum. The bridged USDC.e is not Circle's and is never the chain's USDC.
    stables: {
      USDC: { symbol: "USDC", name: "USD Coin", address: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", decimals: 6, eip3009: true },
      USDT: { symbol: "USDT", name: "Tether USD (USDT0)", address: "0x01bFF41798a0BcF287b996046Ca68b395DbC1071", decimals: 6, eip3009: false },
    },
    defaultStable: "USDC",
    otherStables: [stable("USDC.e", "0x7F5c764cBc14f9669B88837ca1490cCa17c31607", 6)],
    wrappedBtc: [],
    chainlink: {
      // ETH/USD: heartbeat 20 min, deviation 0.15%.
      native: { address: "0x13e3Ee699D1909E989722E753853AE30b17e08c5", maxAgeS: 2 * 3600, tolerancePct: 3 },
      other: {},
      sequencer: { address: "0x371EAD81c9102C9BF4874A9075FFFf170F2Ee389", graceS: 3600 },
    },
    kyber: { slug: "optimism", router: KYBER_ROUTER, executor: KYBER_EXECUTOR },
    dln: { source: DLN_SOURCE, sourceSupported: true },
    debridgeChainId: 10,
    x402: { v1Name: null, caip2: "eip155:10" },
    absent: {
      erc8004Registry: "agent registration is not switched on for this chain",
    },
    simulation: { blockTimeS: 2, tipFallbackWei: 1_000_000n, prevRandao: true, timedBlocks: false, zeroBaseFee: false, swapGas: 2_000_000n, swapGasMax: 8_000_000n, maxGas: 4_000_000n, exactGasEstimate: false },
    // OP stack, like Base: the L1 data fee is charged on top of the gas. getL1Fee (0x4200…000F) for a 112-byte transfer was 1,109,805,889 wei
    // on 2026-12-23; the pad a native `send --amount all` keeps is Base's 0.00005 ETH.
    sendReserve: { l1DataWei: 50_000_000_000_000n },
    l1FeeOracle: OP_GAS_PRICE_ORACLE,
    features: { send: true, swap: true, x402: false, giftcards: false, register: false, checkout: false, amazon: false },
  },
  solana: {
    key: "solana",
    label: "Solana",
    kind: "solana",
    caip2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    hubName: "Solana",
    explorer: { url: "https://solscan.io", tx: "/tx/", address: "/account/" },
    native: { symbol: "SOL", name: "Solana", decimals: 9, oracle: "SOL" },
    stables: { USDC: { symbol: "USDC", name: "USD Coin", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 } },
    defaultStable: "USDC",
    otherStables: [
      { symbol: "USDT", mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", decimals: 6, program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" },
      { symbol: "PYUSD", mint: "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", decimals: 6, program: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" },
    ],
    // cbBTC: Coinbase's mint (exact case), Token program, 8 decimals. Priced from Base's BTC/USD feed (`via` below).
    wrappedBtc: [{ symbol: "cbBTC", name: "Coinbase Wrapped BTC", mint: "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij", decimals: 8, program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", oracle: "BTC" }],
    // Chainlink publishes SOL/USD (and BTC/USD) on Base, not on Solana: the independent SOL and BTC prices are read through that chain's feeds.
    chainlink: { via: "base" },
    debridgeChainId: DEBRIDGE_SOLANA_CHAIN_ID,
    x402: { v1Name: "solana", caip2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" },
    features: { send: true, swap: true, x402: true, giftcards: false, register: false, checkout: true, amazon: true },
  },
});

// ---------------------------------------------------------------- lookups

/** Every chain key the kit knows, in the order they are listed to the owner. */
export const chainKeys = () => Object.keys(REGISTRY);
/** The keys of the EVM chains (the ones that share the wallet's 0x key). */
export const evmChainKeys = () => chainKeys().filter((k) => REGISTRY[k].kind === "evm");
/**
 * The EVM chain a bare 0x address or a command with no chain means. Base: what every v0.3 command meant. A command that takes
 * `--chain` uses the chain named; this is only for the places that never had a chain to name.
 */
export const DEFAULT_EVM_CHAIN = "base";
/** The chain whose Chainlink feeds price an asset for `key` (itself on an EVM chain; Solana reads its SOL/USD on Base). */
export const oracleChainOf = (key) => REGISTRY[key]?.chainlink?.via ?? key;
/** The chain entry for `key`, of any kind; throws on a key the kit does not know. */
export function getChain(key) {
  const c = Object.hasOwn(REGISTRY, String(key)) ? REGISTRY[String(key)] : null;
  if (!c) throw new Error(`unknown chain "${String(key).slice(0, 40)}" (known: ${chainKeys().join(", ")})`);
  return c;
}
/** An EVM chain's entry; throws on a key that is unknown or not an EVM chain. */
export function evmChain(key) {
  const c = getChain(key);
  if (c.kind !== "evm") throw new Error(`${c.label} is not an EVM chain`);
  return c;
}
export const isKnownChain = (key) => typeof key === "string" && Object.hasOwn(REGISTRY, key);
export const isEvm = (key) => isKnownChain(key) && REGISTRY[key].kind === "evm";
export const isSolana = (key) => isKnownChain(key) && REGISTRY[key].kind === "solana";
export const labelOf = (key) => getChain(key).label;
/** The EVM chain with this chain id (a number or a digit string), or null. */
export const evmChainById = (id) => evmChainKeys().map((k) => REGISTRY[k]).find((c) => String(c.chainId) === String(id)) ?? null;
/** deBridge's number for a chain (the EVM chain id; Solana's is deBridge's own, 7565164). Throws on a key the kit does not know. */
export const debridgeChainIdOf = (key) => getChain(key).debridgeChainId;
/** The DLN source contract a bridge FROM this chain goes to, or null when the kit does not bridge from it (BNB Chain, Solana, an unknown key). */
export const dlnSourceOf = (key) => {
  const d = isKnownChain(key) ? REGISTRY[key].dln : null;
  return d?.sourceSupported === true ? d.source : null;
};

/**
 * The solvers deBridge names in an order's `allowedTakerDst` (the only address allowed to fill it), as seen on live orders on
 * 2026-10-16 (Base, Arbitrum, Polygon and Solana destinations): one EVM address (20 bytes) and one Solana key (32 bytes), lower-case 0x hex.
 * An order that names any other taker is not refused (it does not change where the funds go), but it may never be filled, so the
 * kit asks the owner (src/bridge/run.js). An empty field (anyone may fill) is accepted.
 */
export const DLN_KNOWN_TAKERS = deepFreeze(["0x555ce236c0220695b68341bc48c68d52210cc35b", "0x1bdded375f57c27748f09ce52b7a6e2dc46f6c04d61da47e55747e4fed7e7931"]);
export const isKnownDlnTaker = (hex) => typeof hex === "string" && DLN_KNOWN_TAKERS.includes(hex.toLowerCase());

/** The keys of the chains that have a feature ("swap", "x402", ...), registry order. */
export const chainsWith = (feature) => chainKeys().filter((k) => REGISTRY[k].features?.[feature] === true);
export const hasFeature = (key, feature) => isKnownChain(key) && REGISTRY[key].features?.[feature] === true;

/** "Base", "Base and Solana", "A, B and C": the labels of some chains, for a sentence. */
export function labelList(keys) {
  const l = keys.map(labelOf);
  return l.length <= 1 ? l.join("") : `${l.slice(0, -1).join(", ")} and ${l[l.length - 1]}`;
}

/** "base or solana", "a, b or c": chain keys (or any words) for a sentence. */
export const orList = (words) => (words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`);

// bin/sato-agent.js sets this for every practice run. Read here directly: this file holds facts and imports no store.
const inPractice = () => process.env.SATO_AGENT_PRACTICE === "1";
/** What a printed price is called: a practice run's prices are made up (src/practice/state.js), and are never called Chainlink's. */
export const priceName = () => (inPractice() ? "practice price" : "Chainlink");
/** "base|solana": chain keys for a usage line. */
export const pipeList = (words) => words.join("|");

// ---------------------------------------------------------------- explorers

// A practice folder's transactions are simulated: no explorer has them, and a link that looked real would say otherwise.
export const explorerTx = (key, hash) => {
  const e = getChain(key).explorer;
  return inPractice() ? `practice://${key}/tx/${hash}` : `${e.url}${e.tx}${hash}`;
};
export const explorerAddress = (key, address) => {
  const e = getChain(key).explorer;
  return inPractice() ? `practice://${key}/address/${address}` : `${e.url}${e.address}${address}`;
};

// ---------------------------------------------------------------- RPC

/**
 * The RPC endpoints an EVM chain is read and written through, in order: the owner's (rpcEnv: one url, or several separated by
 * commas), else the registry's public list. src/rpc.js moves to the next one when an endpoint turns a call away.
 */
export function rpcUrls(key, env = process.env) {
  const c = evmChain(key);
  const own = String(env[c.rpcEnv] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return own.length ? own : [...c.rpcDefaults];
}
/** The first endpoint of `rpcUrls`. */
export const rpcUrl = (key, env = process.env) => rpcUrls(key, env)[0];

// ---------------------------------------------------------------- tokens

/** The stable entries of a chain as [symbol, entry] pairs. */
export const stablesOf = (key) => Object.entries(getChain(key).stables ?? {});
/** The stable symbols of one chain, or (no key) of every chain: what the fee tier calls a "stable". */
export function stableSymbols(key) {
  const keys = key === undefined ? chainKeys() : [key];
  return [...new Set(keys.flatMap((k) => stablesOf(k).map(([s]) => s)))];
}
export const isStableSymbol = (key, symbol) => Object.hasOwn(getChain(key).stables ?? {}, String(symbol ?? "").toUpperCase());
/** The stable entry on an EVM chain whose address is `address` (any letter case), or null. */
export const stableByAddress = (key, address) => stablesOf(key).map(([, s]) => s).find((s) => s.address && String(s.address).toLowerCase() === String(address).toLowerCase()) ?? null;
export const stableBySymbol = (key, symbol) => getChain(key).stables?.[String(symbol ?? "").toUpperCase()] ?? null;
/** The extra stablecoins a send counts 1:1 on a chain (see the list above), as the registry has them. */
export const otherStablesOf = (key) => getChain(key).otherStables ?? [];
/** The extra stablecoin on an EVM chain at `address` (any letter case), or null. */
export const otherStableByAddress = (key, address) => otherStablesOf(key).find((s) => s.address && String(s.address).toLowerCase() === String(address).toLowerCase()) ?? null;
/** The extra stablecoin on Solana with this mint, or null. */
export const otherStableByMint = (mint) => otherStablesOf("solana").find((s) => s.mint === mint) ?? null;
/** The stable a send / pay uses by default on this chain. */
export const defaultStable = (key) => {
  const c = getChain(key);
  return c.stables[c.defaultStable];
};

/**
 * The "major" assets of an EVM chain, keyed by symbol, as the swap code reads them: every stable, the wrapped native
 * token and the native coin (at the placeholder address). One side of every swap is one of these.
 */
export function majorTokens(key) {
  const c = evmChain(key);
  const out = {};
  for (const s of Object.values(c.stables)) out[s.symbol] = Object.freeze({ symbol: s.symbol, name: s.name, address: s.address, decimals: s.decimals, native: false, major: true });
  const w = c.wrappedNative;
  out[w.symbol] = Object.freeze({ symbol: w.symbol, name: w.name, address: w.address, decimals: w.decimals, native: false, major: true });
  const n = c.native;
  out[n.symbol] = Object.freeze({ symbol: n.symbol, name: n.name, address: NATIVE_PLACEHOLDER, decimals: n.decimals, native: true, major: true });
  return Object.freeze(out);
}

/** A chain's major assets as symbols, in the order prose lists them: its stables, its native coin, its wrapped native ("USDC", "ETH", "WETH"). */
export function majorSymbols(key) {
  const c = getChain(key);
  return [...Object.keys(c.stables), c.native.symbol, ...(c.wrappedNative ? [c.wrappedNative.symbol] : [])];
}

/** The names an owner may use for a wrapped BTC (upper case). "BTC" means the chain's pinned one (where there is exactly one). */
export const WRAPPED_BTC_NAMES = Object.freeze(["BTC", "CBBTC", "WBTC", "BTCB"]);
const NO_PINS = Object.freeze([]);
/** A chain's pinned wrapped BTCs ([{ symbol, name, address | mint, decimals, oracle: "BTC" }, ...]); empty when it pins none. */
export const wrappedBtcsOf = (key) => (isKnownChain(key) ? REGISTRY[key].wrappedBtc ?? NO_PINS : NO_PINS);
/** The pinned wrapped BTC at `id` (an EVM address in any letter case, or a Solana mint, exact case) on chain `key`, or null. */
export function wrappedBtcById(key, id) {
  if (id === undefined || id === null) return null;
  return wrappedBtcsOf(key).find((w) => (w.address ? String(id).toLowerCase() === w.address.toLowerCase() : String(id) === w.mint)) ?? null;
}
/** Is `id` a pinned wrapped BTC of chain `key`? */
export const isWrappedBtcId = (key, id) => wrappedBtcById(key, id) !== null;
/**
 * What a NAME means on chain `key`: { pin } when it is a pin's own symbol (any letter case), or "BTC" on a chain that pins exactly one;
 * { ambiguous: "BTC" } for "BTC" on a chain that pins two (none today); { other } for another wrapped-BTC name (WBTC on
 * Base: a different token there, never silently swapped for the pin); null for any other word, or on a chain that pins none.
 */
export function wrappedBtcByName(key, name) {
  const pins = wrappedBtcsOf(key);
  const n = String(name ?? "").trim().toUpperCase();
  if (!pins.length || !WRAPPED_BTC_NAMES.includes(n)) return null;
  const own = pins.find((w) => w.symbol.toUpperCase() === n);
  if (own) return { pin: own };
  if (n === "BTC") return pins.length === 1 ? { pin: pins[0] } : { ambiguous: "BTC" };
  return { other: n };
}
/** The plain refusal text for a wrapped-BTC name that names no single pin on this chain (wrappedBtcByName gave { other } or { ambiguous }). */
export function wrappedBtcNameRefusal(key, byName) {
  const pins = wrappedBtcsOf(key);
  const list = pins.map((w) => `${w.symbol} (${w.address ?? w.mint})`).join(" and ");
  const label = getChain(key).label;
  if (byName?.ambiguous) return `on ${label} the kit pins two wrapped BTCs, ${list}; say which: ${pins.map((w) => w.symbol).join(" or ")}`;
  const say = pins.length === 1 ? `BTC or ${pins[0].symbol}` : pins.map((w) => w.symbol).join(" or ");
  return `on ${label} the kit's wrapped BTC is ${list}; "${byName?.other}" is a different token there. Say ${say} for the kit's, or give the other token's ${pins[0].address ? "contract" : "mint"} address to trade it as an ordinary token`;
}
/** The pinned wrapped BTCs' symbols on chain `key`, in registry order (["cbBTC"] on Base). */
export const wrappedBtcSymbols = (key) => wrappedBtcsOf(key).map((w) => w.symbol);

/** The Chainlink feed for `asset` ("ETH", "SOL", ...) read through chain `key`: its native feed, or one of its `other` feeds. Null if none. */
export function chainlinkFeed(key, asset) {
  const c = evmChain(key);
  if (c.chainlink?.native && asset === c.native.oracle) return { asset, ...c.chainlink.native };
  const o = c.chainlink?.other?.[asset];
  return o ? { asset, ...o } : null;
}

/** The fixed pad (wei) a native `send --amount all` adds to its gas reserve on a chain whose gas includes an L1 data cost; 0n elsewhere. */
export const sendL1ReserveWei = (key) => evmChain(key).sendReserve?.l1DataWei ?? 0n;

/** An L2's sequencer uptime feed ({ address, graceS }), or null on a chain without one. */
export const sequencerFeed = (key) => evmChain(key).chainlink?.sequencer ?? null;

/** KyberSwap's public aggregator API on an EVM chain (used only to build the simulated sell-back leg and to presize a sale). */
export const kyberApiBase = (key) => `https://aggregator-api.kyberswap.com/${evmChain(key).kyber.slug}/api/v1`;

// ---------------------------------------------------------------- locks

/** The lock a chain's transactions are serialized under. `base-nonce` and `base-swap` keep the names v0.3 used, so a running older bot interlocks. */
export const lockName = (key, what) => `${getChain(key).key}-${what}`;

// ---------------------------------------------------------------- sanity

// The pins an EVM entry may leave out, and only by saying why in its `absent` map: never by silently lacking one.
const MAY_BE_ABSENT = Object.freeze(["kyber", "erc8004Registry", "dln"]);

/**
 * The load check of one EVM entry: it throws on a malformed one, so the kit stops rather than use it. An entry either pins each of
 * MAY_BE_ABSENT or declares it absent with a reason (not both, not neither), and a feature that needs a pin cannot be on without it.
 */
export function checkEvmEntry(key, c) {
  const absent = c.absent ?? {};
  for (const field of Object.keys(absent)) if (!MAY_BE_ABSENT.includes(field)) throw new Error(`chains.js: ${key} declares ${field} absent, which every EVM chain must have`);
  for (const field of MAY_BE_ABSENT) {
    const declared = Object.hasOwn(absent, field);
    if (declared && !(typeof absent[field] === "string" && absent[field].length > 0)) throw new Error(`chains.js: ${key} declares ${field} absent without saying why`);
    if ((c[field] === undefined) !== declared) throw new Error(`chains.js: ${key} must pin ${field} or declare it absent with a reason (never both)`);
  }
  if (c.features.swap && !c.kyber) throw new Error(`chains.js: ${key} has swaps on but pins no swap router`);
  if (c.features.register && !c.erc8004Registry) throw new Error(`chains.js: ${key} has agent registration on but pins no registry`);
  const addrs = [...(c.otherStables ?? []).map((s) => s.address), c.wrappedNative.address, ...(c.kyber ? [c.kyber.router, c.kyber.executor] : []), ...(c.erc8004Registry ? [c.erc8004Registry] : []), ...(c.dln ? [c.dln.source] : []), ...Object.values(c.stables).map((s) => s.address), ...Object.values(c.chainlink.other ?? {}).map((f) => f.address), c.chainlink.native.address, ...(c.chainlink.sequencer ? [c.chainlink.sequencer.address] : []), ...(c.l1FeeOracle ? [c.l1FeeOracle] : []), ...(c.nativeTokenAlias ? [c.nativeTokenAlias] : [])];
  for (const a of addrs) if (!EVM_ADDRESS.test(a)) throw new Error(`chains.js: ${key} has a malformed address ${String(a).slice(0, 50)}`);
  if (c.caip2 !== `eip155:${c.chainId}` || c.viem.id !== c.chainId || c.x402.caip2 !== c.caip2) throw new Error(`chains.js: ${key}'s chain id disagrees with its caip2 / viem chain / x402 network`);
  if (c.dln) {
    if (c.debridgeChainId !== c.chainId || typeof c.dln.sourceSupported !== "boolean") throw new Error(`chains.js: ${key}'s deBridge chain id must be its chain id, and its DLN source must say whether it is supported`);
  } else if (c.debridgeChainId !== undefined) throw new Error(`chains.js: ${key} has a deBridge chain id but declares deBridge absent`);
  // A token whose allowance must go to 0 before it changes: the swap writes that zero (src/swap/evm.js reads `approveZeroFirst`), the
  // bridge does not. The only token the bridge ever approves is USDC, so USDC may not be such a token on a chain the kit bridges from.
  if (c.stables.USDC?.approveZeroFirst && c.dln?.sourceSupported === true) {
    throw new Error(`chains.js: ${key}'s USDC needs approve(0) first, so bridging from it stays off until the bridge's approval writes the zero`);
  }
  if (!c.stables[c.defaultStable]) throw new Error(`chains.js: ${key}'s defaultStable is not one of its stables`);
  // A feature that depends on a property of the default stable cannot be switched on where the stable lacks it.
  const d = c.stables[c.defaultStable];
  if (c.features.x402 && (d.eip3009 !== true || !c.x402.v1Name)) throw new Error(`chains.js: ${key} has x402 on, but its default stable cannot sign an EIP-3009 authorization (or it has no v1 network name)`);
  if (c.features.giftcards && (d.symbol !== "USDC" || d.eip3009 !== true || d.decimals !== 6)) throw new Error(`chains.js: ${key} has gift cards on, but Bitrefill is paid in 6-decimal Circle USDC`);
  if (c.sendReserve && (typeof c.sendReserve.l1DataWei !== "bigint" || c.sendReserve.l1DataWei < 0n)) throw new Error(`chains.js: ${key}'s sendReserve.l1DataWei must be a bigint of wei`);
  const seen = new Set([...Object.values(c.stables).map((x) => x.address.toLowerCase()), c.wrappedNative.address.toLowerCase()]);
  for (const o of c.otherStables ?? []) {
    if (seen.has(o.address.toLowerCase()) || !Number.isInteger(o.decimals)) throw new Error(`chains.js: ${key}'s otherStables entry ${o.symbol} repeats an address or has no decimals`);
    seen.add(o.address.toLowerCase());
  }
  const pins = c.wrappedBtc ?? [];
  if (!Array.isArray(pins) || new Set(pins.map((w) => w.symbol.toUpperCase())).size !== pins.length) throw new Error(`chains.js: ${key}'s wrappedBtc must be a list with one entry per symbol`);
  for (const w of pins) {
    if (!EVM_ADDRESS.test(w.address) || seen.has(w.address.toLowerCase()) || !Number.isInteger(w.decimals) || w.oracle !== "BTC") throw new Error(`chains.js: ${key}'s wrappedBtc ${w.symbol} is malformed, repeats another pin's address, or is not priced as BTC`);
    seen.add(w.address.toLowerCase());
    if (!WRAPPED_BTC_NAMES.includes(w.symbol.toUpperCase()) || w.symbol.toUpperCase() === "BTC" || Object.hasOwn(c.stables, w.symbol.toUpperCase())) throw new Error(`chains.js: ${key}'s wrappedBtc symbol ${w.symbol} is not a wrapped-BTC name, or is a stable's`);
  }
  if (pins.length && !c.chainlink.other?.BTC) throw new Error(`chains.js: ${key} pins a wrapped BTC but has no BTC/USD feed`);
  if (!c.rpcDefaults.length) throw new Error(`chains.js: ${key} has no RPC endpoint`);
}
for (const key of evmChainKeys()) checkEvmEntry(key, REGISTRY[key]);
for (const key of chainKeys().filter((k) => REGISTRY[k].kind === "solana")) {
  for (const w of REGISTRY[key].wrappedBtc ?? []) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(w.mint) || !Number.isInteger(w.decimals) || w.oracle !== "BTC" || !REGISTRY[oracleChainOf(key)]?.chainlink?.other?.BTC) {
      throw new Error(`chains.js: ${key}'s wrappedBtc is malformed, or the chain its price is read through has no BTC/USD feed`);
    }
  }
}
