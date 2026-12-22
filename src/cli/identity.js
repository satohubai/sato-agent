// Identity: the agent's ERC-8004 registration and its Sato Passport.

import { consumeApproval, requestApproval } from "../approvals.js";
import * as baseChain from "../base.js";
import { DEFAULT_EVM_CHAIN, labelOf } from "../chains.js";
import { NeedsApproval, Refused, UsageError } from "../errors.js";
import { integrityRefusals } from "../integrity.js";
import { cancelClaim, cancelClaimLines, issueClaim, issueClaimLines, joinLines, joinPassport, keepWallet, keepWalletLines, parseKeepWallet, parseName, parseVia, passportPendingLines, passportStatus, passportStatusLines, proveWallet, readPending } from "../passport-join.js";
import { parsePassportId, passportResultLines, resolvePassport } from "../passport.js";
import { evmChainFor, loadPolicy } from "../policy.js";
import { makeSigner } from "../referral-names.js";
import { errLine, flags, machine, out, say } from "./io.js";
import { authorizeOwner, hasSolanaKeyFile, walletRefusals } from "./sign.js";

export async function main(command, args) {
  const rest = args;
  switch (command) {
    case "register": {
      const services = (flags.service ?? []).map((s) => {
        const i = s.indexOf("=");
        if (i <= 0) throw new UsageError(`--service must look like name=endpoint (got "${s}")`);
        return { name: s.slice(0, i).trim(), endpoint: s.slice(i + 1).trim() };
      });
      // --passport: a Sato Passport id, checked before anything else (a bad id is a usage error: no approval code is made for it and
      // nothing is built or sent). Nothing is looked up at Sato Hub.
      let passportGiven; // what registerAgent is told: undefined = nothing given, null = none, else the id
      if (flags.passport !== undefined) {
        try {
          passportGiven = resolvePassport(flags.passport).passport;
        } catch (err) {
          throw new UsageError(err.message);
        }
      }
      // Registration spends gas only, so it is not limit-gated, but "ask before
      // every payment" covers it too.
      // The chain: `--chain`, else the owner's one EVM chain that has an ERC-8004 registry (a bot on two says which).
      let regChain;
      try {
        regChain = evmChainFor(flags.chain, "register");
      } catch (err) {
        if (err instanceof Refused) throw err;
        throw new UsageError(err.message);
      }
      // It signs with the key and spends gas: a freeze or a pause stops it like any spend.
      const frozen = integrityRefusals();
      if (frozen.length) throw new Refused(frozen);
      // registerAgent decides which passport the file carries (src/passport.js), or refuses when only the owner can say, and calls this with
      // the answer before it reads a chain, saves or signs anything: what the owner should know first is printed, and in "ask" mode approved.
      const authorize = async ({ passport, leftOut, notes }) => {
        for (const line of notes) (machine ? errLine : say)(line); // with --json on standard error: standard output is the one document
        if (loadPolicy()?.approval !== "ask") return;
        const intent = { cmd: "register", ...(regChain === DEFAULT_EVM_CHAIN ? {} : { chain: regChain }), name: flags.name ?? null, description: flags.description ?? null, image: flags.image ?? null, services, x402_support: Boolean(flags["x402-support"]), ...(passport ? { passport } : {}), ...(leftOut ? { passport_left_out: leftOut } : {}), again: Boolean(flags.again), resume: flags.resume ?? null };
        if (!flags.approve) throw new NeedsApproval(intent, await requestApproval(intent));
        await consumeApproval(flags.approve, intent);
      };
      const r = await baseChain.registerAgent({
        name: flags.name,
        description: flags.description,
        image: flags.image,
        services,
        x402Support: Boolean(flags["x402-support"]),
        passport: passportGiven,
        again: flags.again,
        resume: flags.resume,
        chain: regChain,
        json: Boolean(machine),
      }, undefined, { authorize });
      // Only when the file carries a passport link (what the entry is: the agent's own declaration), with what a later --resume does with it.
      const passportLines = passportResultLines(r, { keeps: baseChain.keepsPassport(r, regChain) }).map((l) => `\n  ${l}`).join("");
      // What this call wrote besides the file (only when it did): the registry tag, and the Base Builder Code (an operator's env choice).
      const extraLines = [
        ...(r.passport_metadata ? [`The registry also holds ${r.passport_metadata} = ${r.passport} for this agent (written with the registration).`] : []),
        ...(r.builder_code ? [`Base Builder Code ${r.builder_code} (ERC-8021) was added to ${flags.resume === undefined ? "both transactions" : "the transaction"} sent here.`] : []),
      ].map((l) => `\n  ${l}`).join("");
      return out(`Registered as ERC-8004 agent ${r.agent_id} on ${labelOf(regChain)} (${r.registry}), registration file stored onchain.\n  ${r.explorer}${passportLines}${extraLines}`, r);
    }
    case "join": {
      const usage = 'join [--name "<name>"] [--via kit|sato-bot] [--no-solana] [--again] [--approve <code>]';
      if (rest.length) throw new UsageError(usage);
      // A bad --name or --via is a usage error before anything else: no approval code is made for it and nothing is signed.
      try {
        parseName(flags.name);
        parseVia(flags.via);
      } catch (err) {
        throw new UsageError(err.message);
      }
      const wrong = walletRefusals({ solana: !flags["no-solana"] && hasSolanaKeyFile() });
      if (wrong.length) throw new Refused(wrong);
      const r = await joinPassport({ name: flags.name, via: flags.via, noSolana: Boolean(flags["no-solana"]), again: Boolean(flags.again) }, { authorize: authorizeOwner });
      // The claim code and its one-click link are printed here, once: they are in neither the settings, the ledger nor any file.
      return out(joinLines(r).join("\n"), r);
    }
    case "passport": {
      const sub = rest[0];
      const usage =
        "passport status | passport pending [--passport <id>] [--chain base|solana] | passport keep [--wallet <address>] [--passport <id>] [--chain base|solana] | passport cancel-claim [--passport <id>] [--chain base|solana] | passport issue-claim [--passport <id>] [--chain base|solana] | passport prove [--passport <id>] [--chain base|solana] | passport set-wallet --agent-id <n> [--chain <chain>] [--dry-run]";
      // --wallet names the wallet to keep: it goes with `passport keep` only.
      if (flags.wallet !== undefined && sub !== "keep") throw new UsageError("--wallet goes with `passport keep` only");
      // --passport <id>: checked first, as for register (a bad id is a usage error and makes no approval code).
      const givenPassport = () => {
        if (flags.passport === undefined) return undefined;
        try {
          return parsePassportId(flags.passport);
        } catch (err) {
          throw new UsageError(err.message);
        }
      };
      if (sub === "status") {
        if (rest.length > 1) throw new UsageError(usage);
        const s = passportStatus();
        return out(passportStatusLines(s).join("\n"), s);
      }
      // pending, keep and cancel-claim (rule D20, v0.6.2). They sign with this folder's keys, so the wallet must be the sealed one first (as for
      // issue-claim); a bad --passport or --wallet is a usage error before that and makes no approval code. `pending` only reads: no approval.
      if (sub === "pending" || sub === "keep" || sub === "cancel-claim") {
        if (rest.length > 1) throw new UsageError(usage);
        const passport = givenPassport();
        let wallet;
        if (sub === "keep") {
          try {
            wallet = parseKeepWallet(flags.wallet);
          } catch (err) {
            throw new UsageError(err.message);
          }
        }
        const wrong = walletRefusals({ solana: String(flags.chain ?? "").toLowerCase() === "solana" });
        if (wrong.length) throw new Refused(wrong);
        if (sub === "pending") {
          const r = await readPending({ passport, chain: flags.chain }, {});
          return out(passportPendingLines(r).join("\n"), r);
        }
        if (sub === "keep") {
          const r = await keepWallet({ passport, chain: flags.chain, wallet: wallet ? wallet.address : undefined }, { authorize: authorizeOwner });
          return out(keepWalletLines(r).join("\n"), r);
        }
        const r = await cancelClaim({ passport, chain: flags.chain }, { authorize: authorizeOwner });
        return out(cancelClaimLines(r).join("\n"), r);
      }
      if (sub === "issue-claim") {
        if (rest.length > 1) throw new UsageError(usage);
        const wrong = walletRefusals({ solana: String(flags.chain ?? "").toLowerCase() === "solana" });
        if (wrong.length) throw new Refused(wrong);
        const r = await issueClaim({ passport: givenPassport(), chain: flags.chain }, { authorize: authorizeOwner });
        return out(issueClaimLines(r).join("\n"), r);
      }
      if (sub === "prove") {
        if (rest.length > 1) throw new UsageError(usage);
        const wrong = walletRefusals({ solana: String(flags.chain ?? "").toLowerCase() === "solana" });
        if (wrong.length) throw new Refused(wrong);
        const r = await proveWallet({ passport: givenPassport(), chain: flags.chain }, { authorize: authorizeOwner });
        return out(`Proved ${r.wallet} on ${r.passport_id}. It is saved here, so register links to it. Proving a wallet makes its control of the passport show on satohub.ai; it says nothing else about the agent.`, r);
      }
      if (sub === "set-wallet") {
        if (rest.length > 1 || flags["agent-id"] === undefined) throw new UsageError("passport set-wallet --agent-id <n> [--chain <chain>] [--dry-run] [--approve <code>]");
        if (!/^\d+$/.test(flags["agent-id"])) throw new UsageError("--agent-id takes the ERC-8004 agent id (a whole number)");
        let chain = DEFAULT_EVM_CHAIN;
        if (flags.chain !== undefined) {
          try {
            chain = evmChainFor(flags.chain, "register");
          } catch (err) {
            if (err instanceof Refused) throw err;
            throw new UsageError(err.message);
          }
        }
        // The wallet file must be this folder's sealed wallet, keys included (see walletRefusals); the approval and the transaction then name the
        // address DERIVED from the key, not the address field of wallet.json.
        const wrong = walletRefusals();
        if (wrong.length) throw new Refused(wrong);
        const signerAddress = makeSigner("base").address;
        // It signs with the key and spends gas, like register: a freeze or a pause stops it like any spend (a dry run signs and sends nothing).
        if (!flags["dry-run"]) {
          const frozen = integrityRefusals();
          if (frozen.length) throw new Refused(frozen);
        }
        // The usual approval: only when the owner chose "ask", and only after the read-only checks passed (ownership, the current wallet,
        // gas), so the owner is never asked to approve something that would be refused anyway. It binds the agent, the chain and the wallet.
        const authorize = async () => {
          if (loadPolicy()?.approval !== "ask") return;
          const intent = { cmd: "passport set-wallet", chain, agent_id: String(BigInt(flags["agent-id"])), wallet: signerAddress };
          if (!flags.approve) throw new NeedsApproval(intent, await requestApproval(intent));
          await consumeApproval(flags.approve, intent);
        };
        const r = await baseChain.setAgentWallet({ agentId: flags["agent-id"], chain, dryRun: Boolean(flags["dry-run"]) }, undefined, { authorize, expectedWallet: signerAddress });
        if (r.already) return out(`Nothing to do: agent ${r.agent_id} on ${labelOf(chain)} already has this wallet (${r.wallet}) as its payment wallet.`, r);
        if (r.dry_run) return out(`DRY RUN: agent ${r.agent_id} on ${labelOf(chain)} belongs to this wallet, its payment wallet is ${r.current_wallet ?? "not set"}, and this wallet holds gas. Run for real, it signs one message and sends one transaction (this wallet's own gas) that sets ${r.wallet}. Nothing was signed or sent.`, r);
        return out(`Set agent ${r.agent_id}'s payment wallet on ${labelOf(chain)} to ${r.wallet}.\n  ${r.explorer}`, r);
      }
      throw new UsageError(usage);
    }
  }
}
