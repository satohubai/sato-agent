// Test only: preloaded (node --import) into a spawned CLI so the Base venue (src/swap/evm.js: quote, verification, sending) is
// test/stubs/auto-swap-evm.mjs. The swap itself, its price check, its limits and the CLI are the real ones.
import { register } from "node:module";

register("./auto-swap-hooks.mjs", import.meta.url);
