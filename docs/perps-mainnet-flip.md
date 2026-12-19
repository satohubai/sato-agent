# Perps: switching Hyperliquid mainnet on (checklist)

**Done in v0.6.5** (the owner's go, 2026-12-19): `HL_MAINNET_ENABLED = true` in `src/perps/signer.js`, with every step below. The list stays as the record, and as the steps to follow in reverse should mainnet ever be switched off again. Before v0.6.5 the build was testnet-only. Switching mainnet on is a reviewed release made only after the owner's go. Never flip it in a feature branch. Each step below has to be done in the same release, because a flipped flag must not leave testnet-only copy or testnet-only tests behind.

## 1. The constant

- Set `HL_MAINNET_ENABLED = true` in `src/perps/signer.js`. It is the only switch. `src/perps/hl.js`, `src/perps/setup.js` and `src/perps/run.js` read it, and each mainnet guard (`hl_mainnet_disabled`) follows it.
- Check that nothing else hard-codes the network: `grep -rn "testnet" src/perps bin`. The only testnet code paths left should be `SATO_AGENT_HL_TESTNET=1`, which selects testnet, and `HL_API.testnet`.

## 2. The copy

- **Help:** `PERPS_HELP` builds its network words from the flag (`PERPS_NETWORK_TEXT` in `src/perps/setup.js`), so it changes by itself. Read `sato-agent help` once to confirm.
- **`perps status`:** `perpsStatusLines` already follows the flag (", switched off in this build" appears only while it is false).
- **README, "Perps on Hyperliquid":**
  - Rewrite the "**This build: testnet only.**" paragraph so it names mainnet as the default network and `SATO_AGENT_HL_TESTNET=1` for testnet.
  - Rewrite every "in this testnet-only build" sentence: the close bullet, and the network list under "Files, network and privacy" (`perps open`, `close` and `close-all` reach `api.hyperliquid.xyz` unless `SATO_AGENT_HL_TESTNET=1` is set).
  - `test/perps-run.test.js` ("docs and copy") ties the README paragraph to the flag, so it fails until the paragraph is rewritten.
- **The refusal texts:** the `hl_mainnet_disabled` messages ("switched off in this kit build") can no longer be reached once the flag is on. Leave them in place.
- **Code comments that say "testnet only":** `src/perps/hl.js` (the header), `src/perps/signer.js` (the constant's comment) and `src/perps/run.js` (the header). Update them.
- **Hyperliquid's own terms:** read the jurisdiction statement (`JURISDICTION_STATEMENT`) against Hyperliquid's current terms again before the release.

## 3. The tests that assert the mainnet refusal

These pin `HL_MAINNET_ENABLED === false` or expect `hl_mainnet_disabled`. At the flip, invert them or parameterise them on the flag. Keep each one's intent: no request, no signature and no file before the guard when the flag is off, and the normal path when it is on.

- `test/perps-signer.test.js`, "constants: mainnet off; …" (`assert.equal(HL_MAINNET_ENABLED, false)`).
- `test/perps-signer.test.js`, "mainnet is refused (HL_MAINNET_ENABLED = false), for signing and for sending".
- `test/perps-run.test.js`, the "hl_mainnet_disabled: open and close refuse mainnet before any read" subtest.
- `test/perps-setup.test.js`, "mainnet is refused before anything (HL_MAINNET_ENABLED stays false)".
- `test/perps-policy.test.js`, "CLI: … perps enable on mainnet exits 3". It runs the CLI with `SATO_AGENT_HL_TESTNET` unset, which means mainnet; after the flip, the CLI must not reach the real network from a test.
- `test/perps-run.test.js`, "docs and copy" (the README paragraph tied to the flag, see step 2).
- `scripts/testnet-run.mjs` checks that the kit refuses mainnet ("order on mainnet", "hlClient(mainnet).send refused"). Turn those into checks that the flag is on, or drop them.

The per-network jurisdiction confirmation (`networks[network].jurisdiction` in `perps.json`) needs no change: a yes given on testnet never counts on mainnet, so every owner is asked again on mainnet, where real money is at stake.

## 4. The server (Sato Hub)

- Sato Hub serves one Hyperliquid network per deployment. `SATO_PERPS=on` with `SATO_PERPS_TESTNET` unset means mainnet; `SATO_PERPS_TESTNET=on` means testnet.
- The kit refuses a signed plan for another network (`response_mismatch` on `network`, `verifyPlan` in `src/perps/run.js`). So once production is on mainnet, a kit running with `SATO_AGENT_HL_TESTNET=1` can no longer open on production, and a testnet-only kit build gets no mainnet plan it would accept. Closing needs no Sato Hub and is not affected.
- Order: release the kit with the flag on, then unset `SATO_PERPS_TESTNET` in production, both after the owner's go. Between the two steps, mainnet kits get testnet plans and refuse them: openings are refused, nothing is signed.

## 5. Release notes

Add one line to `CHANGELOG.md`, `README.md` ("Upgrading to …") and `BOT.md`. For example:

> Perps on Hyperliquid now run on mainnet (testnet with `SATO_AGENT_HL_TESTNET=1`). The builder fee approval, the trading key and the notional counted against your perps limits are per network. `perps enable` asks again on mainnet, the jurisdiction confirmation included: a yes given on testnet does not count there.

Bump the version pins as every release does (`package.json`, `npm-shrinkwrap.json`, the install lines and the tests that pin them).
