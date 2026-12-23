# Node 20 and the Solana libraries

Facts found on 2026-12-22, for a later decision. Versions move; check them again before acting.

## Today

- The kit states Node 20.18 or newer and uses `@solana/kit` 8.4.0 with `@solana-program/token` 0.17.0.
- `@solana/errors` (pulled by `@solana/kit`) depends on `commander` 15.0.0, which declares Node >= 22.12. It is that library's command-line tool; the kit never loads it (`test/setup-docs.test.js`).
- Below Node 22.12 a normal install works and prints one engine warning; `npm install --engine-strict` fails. `test/packaging.test.js` asserts that `commander` 15 is the only package that excludes the floor.
- The `overrides` entry in `package.json` puts `commander` 14.0.2 in this repository's own install. npm does not apply a package's overrides when someone else installs it.

## What a change would take

- The newest `@solana/kit` line on `commander` 14 is 6.9.0 (`@solana/errors` 6.10.0 and later ask for `commander` 15). Moving to it is two majors back on the library that builds and signs every Solana transaction.
- With kit 6.9.0, `@solana-program/token` would be 0.13.0: 0.14.0 declares Node >= 24.
- `@x402/svm` also pulls `@solana/program-client-core` ^6.1.0, which resolves to a 6.10 release (and so to `commander` 15) unless the tree is resolved again to 6.9.0.
- On 2026-12-22 the test suite passed on kit 6.9.0 with token 0.13.0, against fake servers and signers only. Nothing was run on a chain.

The downgrade was not taken: it changes a signing path to remove a warning that only a strict install fails on.
