// Test only: preloaded into a spawned CLI (node --import) so `swap` runs against test/stubs/kit-update-swap-stub.mjs instead of
// src/swap/run.js. The CLI and src/kit-update.js are the real ones. See test/kit-update-doctor.test.js.
import { register } from "node:module";

register("./kit-update-hooks.mjs", import.meta.url);
