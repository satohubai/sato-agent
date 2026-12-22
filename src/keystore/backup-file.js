// The backup written to a file (`backup --to`). The keys go into a new file only its owner can read, and nowhere else: not over
// a file that is there, and not into a git working tree, where the next commit could carry them off this computer.

import fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { PlainError } from "../errors.js";

/** The absolute path a backup may be written to, or a PlainError saying why not. Writes nothing. */
export function backupTarget(to) {
  const asked = resolve(to);
  let dir;
  try {
    dir = fs.realpathSync(dirname(asked)); // a link into a repository is that repository
  } catch {
    throw new PlainError(`There is no folder ${dirname(asked)}. No backup was written.`);
  }
  for (let d = dir; ; d = dirname(d)) {
    if (fs.existsSync(join(d, ".git"))) throw new PlainError(`${asked} is inside the git repository ${d}, where a commit could send the keys off this computer. No backup was written. Name a file outside any repository.`);
    if (d === dirname(d)) break;
  }
  const target = join(dir, basename(asked));
  if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new PlainError(`${target} is already there, and a backup never replaces a file. No backup was written. Name a new file.`);
  return target;
}

export function writeBackupFile(target, text) {
  try {
    fs.writeFileSync(target, text, { mode: 0o600, flag: "wx" });
    fs.chmodSync(target, 0o600);
  } catch (err) {
    throw new PlainError(`The backup could not be written to ${target} (${err.code ?? "unknown error"}).`);
  }
}
