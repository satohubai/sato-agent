import test from "node:test";
import assert from "node:assert/strict";
import { Pending } from "../src/errors.js";
import { unseenResetNote } from "../src/text.js";

const HASH = `0x${"ab".repeat(32)}`;
const note = (details) =>
  unseenResetNote(new Pending("no receipt yet.", details), { symbol: "USDC", spender: "the router", chain: "Base", explorerOf: (h) => `https://explorer.example/tx/${h}` });

test("a reset that was sent and not seen in a block is named, with its link and its chain", () => {
  assert.equal(
    note({ tx: HASH }),
    `nothing is left of the approval of USDC to the router, but the transaction that sets it to 0 has not been seen in a block (https://explorer.example/tx/${HASH}). It moves no money; until it lands or is dropped, the next transaction from this wallet on Base may have to wait for it.`,
  );
});

test("a reset whose hash nobody gave (an outside signer that did not answer) is still named, without a link", () => {
  assert.match(note({}), /has not been seen in a block\. It moves no money; .* on Base may have to wait for it\.$/);
});

test("no wait is announced for a reset that was never sent, or whose place another transaction took", () => {
  assert.equal(note({ tx: HASH, sent: false }), "");
  assert.equal(note({ tx: HASH, replaced_by: `0x${"cd".repeat(32)}` }), "");
});
