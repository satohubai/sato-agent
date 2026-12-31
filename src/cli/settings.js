// The owner's own settings (shipping address, referrer) and the agent's referral name.

import { readFileSync } from "node:fs";
import { consumeApproval, requestApproval } from "../approvals.js";
import { isKnownChain } from "../chains.js";
import { DamagedFile, NeedsApproval, PlainError, Refused, UsageError } from "../errors.js";
import { REFERRAL_SHARE_PERCENT } from "../facts.js";
import { requireModules } from "../grants.js";
import { walletNotSealed } from "../integrity.js";
import { savedPassport } from "../passport.js";
import { practiceFlag } from "../practice/suggest.js";
import { createReferralName, declineOffer, lookupReferralName, ownReferral, referralShow, setReferralPayout, shareTextLines, shareTexts, takeOffer } from "../referral-names.js";
import { clearShipTo, isReferralName, parseReferrerInput, referrer as savedReferrer, setReferrer, setShipTo, settingsFromJson, SHIP_FIELDS, shipTo, shipToLines, shortReferrer } from "../settings.js";
import { flags, out } from "./io.js";
import { CHAIN_ALL } from "./usage.js";

export async function main(command, args) {
  const rest = args;
  switch (command) {
    case "settings": {
      if (rest[0] === "set") {
        if (flags["ship-clear"] && (flags.stdin || flags.referrer !== undefined || SHIP_FIELDS.some(([, flag]) => flags[flag.slice(2)] !== undefined))) {
          throw new UsageError("--ship-clear removes the address; it cannot be combined with --stdin, --referrer or the --ship-* flags");
        }
        if (flags["ship-clear"]) {
          const removed = clearShipTo();
          return out(removed ? "Shipping address removed from this computer." : "No shipping address was set.", { ship_to: null, removed });
        }
        let s = null;
        let ref;
        try {
          const fromFlags = Object.fromEntries(SHIP_FIELDS.map(([key, flag]) => [key, flags[flag.slice(2)]]).filter(([, v]) => v !== undefined));
          if (flags.stdin && Object.keys(fromFlags).length) throw new Error("use either --stdin or the --ship-* flags, not both");
          // --stdin: a JSON object on standard input, so the address is never in the command line (or a process list).
          const fromStdin = flags.stdin ? settingsFromJson(readFileSync(0, "utf8")) : null;
          const ship = fromStdin ? fromStdin.ship : fromFlags;
          if (flags.referrer !== undefined && fromStdin?.referrer !== undefined) throw new Error("use either --referrer or a referrer key on --stdin, not both");
          const refRaw = flags.referrer ?? fromStdin?.referrer;
          if (!Object.keys(ship).length && refRaw === undefined) {
            throw new Error(`settings set needs at least one of: ${SHIP_FIELDS.map(([, f]) => f).join(", ")}, --referrer`);
          }
          const parsedRef = refRaw !== undefined ? parseReferrerInput(refRaw) : null; // refused before anything is written
          // A referrer that came on standard input: bin/sato-agent.js could not see it, so its module is asked for here.
          if (parsedRef?.referrer) await requireModules([{ name: "settings set --referrer", module: "trading" }]);
          // A referral name is checked with Sato Hub before anything is saved (not found or no answer: refused, nothing written).
          if (parsedRef?.referrer && isReferralName(parsedRef.referrer)) {
            // A bot cannot be referred by itself: its own name is never its referrer (nothing is looked up or saved).
            if (parsedRef.referrer === ownReferral().name) throw new PlainError("That is this bot's own referral name; a bot can't be referred by itself.");
            await lookupReferralName(parsedRef.referrer);
          }
          // Where 30% of Sato Hub's fee goes is the owner's decision, in every approval mode (v0.5.3): setting or changing the
          // referrer stops with exit 5 and a one-time code for this exact referrer; the same command with --approve <code> saves it.
          // Removing it (`none`) and re-saving the one already saved change nothing and stay free. Nothing at all is written before this.
          if (parsedRef?.referrer && parsedRef.referrer !== savedReferrer()) {
            const intent = { cmd: "settings set --referrer", referrer: parsedRef.referrer };
            if (!flags.approve) throw new NeedsApproval(intent, await requestApproval(intent, { ledgerIntent: { cmd: intent.cmd, referrer: shortReferrer(parsedRef.referrer), from: savedReferrer() ? shortReferrer(savedReferrer()) : null } }));
            await consumeApproval(flags.approve, intent).catch((e) => { throw e instanceof Refused ? e : new PlainError(e.message); });
          }
          if (Object.keys(ship).length) s = setShipTo(ship);
          if (refRaw !== undefined) ref = setReferrer(refRaw);
        } catch (err) {
          if (err instanceof Refused || err instanceof PlainError || err instanceof NeedsApproval || err instanceof DamagedFile) throw err;
          throw new UsageError(err.message); // names the flag, never echoes a value
        }
        const shipText = s ? `Shipping address saved on this computer only (mode 600). It is sent only inside an Amazon order request to Sato Hub, and never written to the spend log.\n${shipToLines(s).map((l) => `  ${l}`).join("\n")}\nRead it back to the owner to confirm it.` : null;
        const refText = ref
          ? ref.referrer
            ? `Referral ${isReferralName(ref.referrer) ? "name" : "address"} ${ref.changed ? "saved" : "unchanged"}: ${ref.referrer}\nSato Hub pays it ${REFERRAL_SHARE_PERCENT}% of its swap fee on this agent's swaps, weekly in USDC. It does not change what the owner pays or where the fee goes. After each confirmed swap the kit tells Sato Hub which transaction it was (once; Sato Hub keeps it private).`
            : ref.changed
              ? "Referral removed. Swaps no longer carry one, and nothing is reported to Sato Hub after a swap."
              : "No referral was set."
          : null;
        return out([shipText, refText].filter(Boolean).join("\n"), { ...(s ? { ship_to: s } : {}), ...(ref ? { referrer: ref.referrer, referrer_changed: ref.changed } : {}) });
      }
      if (rest[0] !== undefined && rest[0] !== "show") throw new UsageError("settings show | settings set --ship-name <n> --ship-line1 <l> [--ship-line2 <l>] --ship-city <c> --ship-state <s> --ship-zip <z> --ship-country US --ship-email <e> | settings set --ship-clear | settings set --referrer <name|address|none>");
      const s = shipTo();
      const ref = savedReferrer();
      const shipText = s ? `Shipping address (kept on this computer only):\n${shipToLines(s).map((l) => `  ${l}`).join("\n")}` : `No shipping address set. Amazon orders need one: \`settings set --stdin${practiceFlag()}\` with a JSON object of name, line1, line2, city, state, postalCode, country, email on standard input.`;
      const refText = ref ? `Referral ${isReferralName(ref) ? "name" : "address"}: ${ref} (Sato Hub pays it ${REFERRAL_SHARE_PERCENT}% of its swap fee on this agent's swaps, weekly in USDC; \`settings set --referrer none${practiceFlag()}\` removes it)` : `No referral set (\`settings set --referrer <name or address>${practiceFlag()}\` if someone shared this kit with you).`;
      // Only when one is saved (by `register --passport`): the Sato Passport id this agent's registration file links to.
      const pass = savedPassport();
      const passText = pass ? `\nSato Passport link: ${pass} (\`register\` adds it to the ERC-8004 registration file as the agent's own declaration; \`register --passport none\` removes it)` : "";
      return out(`${shipText}\n${refText}${passText}`, { ship_to: s, referrer: ref, ...(pass ? { passport: pass } : {}) });
    }
    case "referral": {
      const sub = rest[0];
      // Where payouts go is the owner's decision, in every approval mode: the command stops with exit 5 and a one-time code for this
      // exact intent (the full address, so the owner can check it); the same command with --approve <code> signs it.
      const authorizePayout = async (intent, ledgerIntent) => {
        if (!flags.approve) throw new NeedsApproval(intent, await requestApproval(intent, { ledgerIntent }));
        await consumeApproval(flags.approve, intent);
      };
      const usage = `referral create --chain ${CHAIN_ALL} [--payout <address>] | referral set-payout <address> | referral show | referral share-text | referral offer --when setup|swap | referral decline`;
      // These two sign with the wallet's key, so it has to be the wallet the seal names: bin/sato-agent.js does not open the wallet file, and
      // cannot tell a seal made for another wallet, or an older folder from one whose seal was deleted.
      if (sub === "create" || sub === "set-payout") {
        const wrong = walletNotSealed();
        if (wrong.length) throw new Refused(wrong);
      }
      if (sub === "create") {
        if (rest.length > 1) throw new UsageError(usage);
        const chain = (flags.chain || "").toLowerCase();
        // Any EVM chain signs with the same key, so it is the same name and the same payout class (base): the chain only says which wallet.
        if (!isKnownChain(chain)) throw new UsageError(`referral create --chain ${CHAIN_ALL} [--payout <address>]`);
        const r = await createReferralName({ chain, payout: flags.payout }, { authorize: authorizePayout });
        const texts = shareTexts(r.name);
        const where = r.payout
          ? `Payouts go to ${shortReferrer(r.payout)} on ${r.payout_chain === "solana" ? "Solana" : "Base"}, weekly in USDC.`
          : `The payout address stays as Sato Hub already has it (a repeat create does not change it). \`referral set-payout <address>\` sets it.`;
        return out(
          [
            r.created ? `Created. This bot's referral name: ${r.name}` : `This bot already had a referral name: ${r.name}`,
            where,
            `Bots copied from your share are referred by ${r.name}: ${REFERRAL_SHARE_PERCENT}% of Sato Hub's swap fee on their swaps, paid weekly in USDC. They pay the same fee either way. Only swaps count, and no amount is promised.`,
            "",
            "What a share carries (these three texts, nothing else):",
            ...shareTextLines(r.name),
            "",
            "Nothing was posted or sent. The owner reviews the share and publishes it.",
          ].join("\n"),
          { name: r.name, created: r.created, signing_chain: r.chain, payout: r.payout ? shortReferrer(r.payout) : null, payout_chain: r.payout_chain, share_text: texts },
        );
      }
      if (sub === "set-payout") {
        if (!rest[1] || rest.length > 2) throw new UsageError("referral set-payout <address>");
        const r = await setReferralPayout(rest[1], { authorize: authorizePayout });
        return out(r.changed ? `Payouts for ${r.name} now go to ${shortReferrer(r.payout)} on ${r.payout_chain === "solana" ? "Solana" : "Base"}, weekly in USDC.` : `Payouts for ${r.name} already go to ${shortReferrer(r.payout)}. Nothing changed.`, { name: r.name, changed: r.changed, payout: shortReferrer(r.payout), payout_chain: r.payout_chain });
      }
      if (sub === "show") {
        if (rest.length > 1) throw new UsageError(usage);
        const v = referralShow(savedReferrer());
        return out(v.text, v.data);
      }
      if (sub === "share-text") {
        if (rest.length > 1) throw new UsageError(usage);
        const own = ownReferral();
        if (!own.name) throw new PlainError("Run referral create first.");
        return out(shareTextLines(own.name).join("\n"), { name: own.name, share_text: shareTexts(own.name) });
      }
      if (sub === "offer") {
        if (rest.length > 1 || !["setup", "swap"].includes(flags.when ?? "")) throw new UsageError("referral offer --when setup|swap");
        const offer = takeOffer(flags.when);
        if (flags.json) return out("", { when: flags.when, offer });
        if (offer) console.log(offer);
        return;
      }
      if (sub === "decline") {
        if (rest.length > 1) throw new UsageError(usage);
        const recorded = declineOffer();
        return out(recorded ? "Noted. The offer to share this bot will not come up again." : "Already noted. The offer will not come up again.", { declined: true, recorded });
      }
      throw new UsageError(usage);
    }
  }
}
