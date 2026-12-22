// Plain facts more than one module states, in a file that imports nothing: `help`, `price` and `research` say them without loading
// the module they belong to. Each one is still exported from that module too.

/** How long a raise waits before it takes effect (src/policy.js says why). */
export const RAISE_DELAY_MS = 24 * 60 * 60 * 1000;
/** The referrer's share of Sato Hub's swap fee, in percent. The ONE place the kit says it (BOT.md repeats it in words). */
export const REFERRAL_SHARE_PERCENT = 30;
/** The chains this version bridges FROM (src/bridge/run.js). */
export const BRIDGE_SOURCES = Object.freeze(["base", "arbitrum", "polygon"]);
/** The rule of the refusal that asks the owner whether an agent's file links to the saved passport (src/passport.js). */
export const PASSPORT_UNDECIDED = "passport_undecided";
