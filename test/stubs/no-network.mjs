// Test only: preloaded (node --import) into a spawned CLI that must never reach a real network (Hyperliquid mainnet included,
// now that the kit's perps run there by default). Every fetch is refused before it leaves, and its URL is appended, one per
// line, to the file named by SATO_TEST_FETCH_LOG so the test can see what the command tried. Nothing in src/ knows about this.
import { appendFileSync } from "node:fs";

globalThis.fetch = async (url) => {
  const href = typeof url === "string" ? url : url instanceof URL ? url.href : String(url?.url ?? url);
  if (process.env.SATO_TEST_FETCH_LOG) appendFileSync(process.env.SATO_TEST_FETCH_LOG, `${href}\n`);
  throw new TypeError(`network blocked in tests: ${href.slice(0, 80)}`);
};
