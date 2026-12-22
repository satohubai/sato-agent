// The extensions the owner added: one small file in the kit's folder, `extensions.json` (0600). It holds what was granted (where the
// server is, the names of the environment variables it gets, the digest of every tool it listed, the tools the owner selected) and no
// value of any variable. It is not part of the seal (src/integrity.js): someone who can edit this folder can edit it too.

import fs from "node:fs";
import { join } from "node:path";
import { DamagedFile, UsageError } from "../errors.js";
import { home, readJson, withLock, writePrivate } from "../store.js";

export const registryFile = () => join(home(), "extensions.json");

/** An extension's id: no "_", so that `ext_<id>_<tool>` reads one way only. */
export const ID = /^[a-z][a-z0-9-]{0,23}$/;

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

export function checkId(id) {
  if (typeof id !== "string" || !ID.test(id)) throw new UsageError("an extension's name is 1 to 24 characters: lower-case letters, digits and \"-\", starting with a letter.");
  return id;
}

export function readAll() {
  const data = readJson(registryFile());
  if (data === null) return {};
  if (!isObject(data) || !isObject(data.extensions)) throw new DamagedFile(registryFile(), `${registryFile()} is not written as this kit writes it, so no extension is used. Tell the owner.`);
  return data.extensions;
}

/** The record for `id`, or a usage error that says how to see what is there. */
export function get(id) {
  checkId(id);
  const record = readAll()[id];
  if (!record || !Object.hasOwn(readAll(), id)) throw new UsageError(`there is no extension called ${id}. \`sato-agent ext list\` shows the ones added here.`);
  return record;
}

/** Change the registry under its lock. `fn(all)` edits in place. With no extension left, the file is removed. */
export function change(fn) {
  return withLock(
    async () => {
      const all = readAll();
      const out = fn(all);
      if (Object.keys(all).length) writePrivate(registryFile(), JSON.stringify({ extensions: all }, null, 2) + "\n", { atomic: true });
      else fs.rmSync(registryFile(), { force: true });
      return out;
    },
    { name: "extensions" },
  );
}
