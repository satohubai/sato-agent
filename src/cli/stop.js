// `stop` ends every new spend from this folder at once; `resume` ends the stop, with the owner's approval (src/stop.js). Neither makes a
// network request. `stop` reads no wallet, no limits and no choices, so it works when they are missing or damaged.

import fs from "node:fs";
import { PlainError, UsageError } from "../errors.js";
import { pauseCauseText, peekIntegrity } from "../integrity.js";
import { approvalsDamaged, assertStopCanEnd, endStop, readStop, setStop, stopShown } from "../stop.js";
import { home, paths } from "../store.js";
import { clean } from "../text.js";
import { flags, out, untilText } from "./io.js";

/** What still holds spending back once the stop is over: `resume` ends neither a pause nor a freeze. */
function remaining() {
  try {
    const s = peekIntegrity();
    return {
      frozen: s.problems.map((p) => p.rule),
      paused_until: s.paused ? s.paused_until : null,
      lines: [
        s.problems.length ? `still frozen:    ${s.problems.map((p) => p.rule).join(", ")}. \`resume\` does not end a freeze; \`status\` says what to do.` : null,
        s.paused ? `still paused:    until ${s.paused_until} (${untilText(s.paused_until)}), after ${pauseCauseText(s.pause_cause)}. \`resume\` does not end a pause; \`unpause\` does, with the owner's approval.` : null,
      ].filter(Boolean),
    };
  } catch (err) {
    return { frozen: null, paused_until: null, lines: [`still unknown:   whether this folder is frozen or paused could not be read (${clean(err.message, 200)}).`] };
  }
}

function resumeCard(s, left) {
  return [
    "RESUME: end the stop. Nothing changes until the owner approves.",
    `folder:          ${home()}`,
    `stopped since:   ${s.since ?? "unknown (the stop does not say when)"}`,
    "what it does:    this folder can sign and send again, under the owner's limits as they are. The stop and this decision stay in the ledger.",
    "old approvals:   every approval code from before now stops working. What was previewed or approved before the stop has to be asked for again.",
    "already sent:    a transaction sent before the stop is not affected by the stop or by this. `reconcile` shows what became of it.",
    ...left.lines,
    "Only approve if YOU asked for this. The code shows only that the owner saw this plan and said yes in this chat; an agent that has the code could pass it too.",
  ];
}

export async function main(command, rest) {
  switch (command) {
    case "stop": {
      if (rest.length) throw new UsageError("stop");
      const r = setStop();
      if (!r.recorded) {
        const why = r.state.file === "unseen" ? "the folder cannot be read" : `the stop could not be written (${clean(r.error ?? "error", 40)})`;
        throw Object.assign(
          new PlainError(`NOT STOPPED for certain: ${why}. Folder: ${home()}. ${r.state.stopped ? "This version of the kit refuses to sign while it cannot read that folder, but no stop was recorded, so that ends when the folder can be read again. " : ""}To be sure, end every sato-agent process on this computer.`),
          { code: "stop_failed" },
        );
      }
      const shown = stopShown(r.state);
      const wallet = fs.existsSync(paths.wallet());
      return out(
        [
          `${r.already ? "STOPPED (it already was)" : "STOPPED"}${shown.since ? `, since ${shown.since}` : ""}. Folder: ${home()}`,
          "This was read back from the disk. From now on this kit signs and sends nothing new from this folder, also not what was previewed or approved before.",
          wallet ? null : "There is no wallet in this folder. If the agent uses another one (SATO_AGENT_HOME), that one is NOT stopped.",
          shown.recorded_in.includes("ledger.jsonl") ? null : "It is recorded in stop.json only, not in the ledger: deleting that one file would end it without a trace.",
          shown.recorded_in.includes("stop.json") ? null : "It is recorded in the ledger only: stop.json could not be written.",
          "Still possible: lookups that need no signature, `status`, `history`, `reconcile`, `backup`, `policy set` and `policy cancel`, and closing perps positions (`perps close`, `perps close-all`, `perps revoke`). A stop closes no position by itself.",
          "Not covered: another folder or computer, a sato-agent process on a version from before `stop` existed (it does not look for the stop; end that process), and a transaction that was already sent (`sato-agent reconcile` shows what became of it).",
          "Only the owner ends it: `sato-agent resume` shows what it would do and asks for the owner's approval. The kit cannot tell who types a command, and a program that can write to this folder could take the stop away or use the key without this kit. If the agent itself is not trusted any more, move the funds out with the backup.",
        ].filter(Boolean).join("\n"),
        { stopped: true, already: r.already, since: shown.since, folder: home(), wallet_here: wallet, recorded_in: shown.recorded_in },
      );
    }
    case "resume": {
      if (rest.length) throw new UsageError("resume [--approve <code>]");
      const s = readStop();
      const left = remaining();
      if (!s.stopped) return out(["Nothing to resume: this folder is not stopped.", ...left.lines].join("\n"), { stopped: false, resumed: false, frozen: left.frozen, paused_until: left.paused_until });
      assertStopCanEnd(s);
      // Loaded here, so `stop` never depends on them.
      const { authorizeOwner } = await import("./sign.js");
      const { damagedApprovals, voidApprovals } = await import("../approvals.js");
      const assertApprovals = () => {
        const path = damagedApprovals();
        if (path) throw approvalsDamaged(path);
      };
      assertApprovals(); // before a code is asked for or used, and again before the old ones are ended
      // The kit's usual owner approval: exit 5 and a one-time code for this exact stop; the same command with --approve ends it.
      await authorizeOwner({ cmd: "resume", stop: s.key, since: s.since }, resumeCard(s, left));
      const r = endStop(s.key, { code: flags.approve, forget: () => (assertApprovals(), voidApprovals()) });
      const now = remaining();
      return out(
        [
          `Resumed at ${r.ended_at}, with the owner's approval (code ${flags.approve}).${r.since ? ` It had been stopped since ${r.since}.` : ""}`,
          now.lines.length ? "The stop is over, and something else still holds spending back:" : "This folder can sign and send again, under the owner's limits.",
          ...now.lines,
          "Approval codes from before this moment no longer work: ask the owner again.",
          "Recorded in the ledger; `history` shows it. Tell the owner what resume did, as printed here.",
        ].join("\n"),
        { stopped: false, resumed: true, resumed_at: r.ended_at, since: r.since, frozen: now.frozen, paused_until: now.paused_until },
      );
    }
  }
}
