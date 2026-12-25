/**
 * Pure filesystem helpers for reading a workbench folder's revision and `state.json`.
 *
 * Shared by `./store.js` and `./page.js` so `Workbench` (`./page.js`) and the root plugin bundle
 * (`./index.js`) never pull in `@prismshadow/penguin-core`'s full barrel.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isTempName } from "@prismshadow/penguin-library-agent/agent-vocab";
import { isSafeRelPath } from "@prismshadow/penguin-library-http/contained-file";
import { blobOid, isGitName, treeId, type SourceFile } from "./repo.js";

export { isSafeRelPath };
export const STATE_FILE = "state.json";
export const UI_DIR = "ui";
/** Suffix for staged writes so the watcher and revision hash ignore our own scratch files. */
export const TMP_SUFFIX = ".penguin-tmp";

function isSourceName(name: string): boolean {
  return name !== "node_modules" && !name.startsWith(".") && !isTempName(name);
}

const isStateName = (name: string): boolean => name.toLowerCase() === STATE_FILE;

export function isSourcePath(rel: string): boolean {
  const segments = rel.split("/");
  return (
    isSafeRelPath(rel) &&
    !isStateName(segments[0] ?? "") &&
    segments.every((segment) => isSourceName(segment) && !isGitName(segment))
  );
}

export async function walkSourceFiles(
  dir: string,
  refused: string[],
  prefix = "",
): Promise<string[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    if (!isSourceName(e.name) || (prefix === "" && isStateName(e.name))) continue;
    const rel = prefix === "" ? e.name : `${prefix}/${e.name}`;
    if (isGitName(e.name)) refused.push(rel);
    else if (e.isDirectory()) out.push(...(await walkSourceFiles(path.join(dir, e.name), refused, rel)));
    else if (e.isFile()) out.push(rel);
  }
  return out.sort();
}

export async function readSourceFiles(dir: string, files: string[]): Promise<SourceFile[]> {
  const out: SourceFile[] = [];
  for (const rel of files) {
    try {
      out.push({ rel, body: await fs.readFile(path.join(dir, rel)) });
    } catch {
      continue;
    }
  }
  return out;
}

export function revisionOfSource(files: readonly SourceFile[]): string {
  return treeId(files.map((f) => ({ rel: f.rel, oid: blobOid(f.body) })));
}

export interface FolderSnapshot {
  readonly id: string;
  readonly dir: string;
  readonly revision: string;
  readonly pkg: { readonly name: string; readonly version: string | null };
}

/** Reads package metadata and content revision without pulling icon/core-barrel utilities. */
export async function readFolderSnapshot(dir: string, id: string): Promise<FolderSnapshot | null> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(dir, "package.json"), "utf8");
  } catch {
    return null;
  }
  let pkg: { name?: unknown; version?: unknown } = {};
  try {
    pkg = JSON.parse(raw) as typeof pkg;
  } catch {
    // Broken package.json is still reported by readPackage() on load.
  }
  const refused: string[] = [];
  const files = await walkSourceFiles(dir, refused);
  const source = await readSourceFiles(dir, files);
  return {
    id,
    dir,
    revision: revisionOfSource(source),
    pkg: {
      name: typeof pkg.name === "string" && pkg.name !== "" ? pkg.name : id,
      version: typeof pkg.version === "string" ? pkg.version : null,
    },
  };
}

export async function readState(dir: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(path.join(dir, STATE_FILE), "utf8")) as unknown;
  } catch {
    return null;
  }
}

const tempPath = (file: string) => `${file}${TMP_SUFFIX}${randomBytes(6).toString("hex")}`;

export async function writeState(dir: string, state: unknown): Promise<void> {
  const file = path.join(dir, STATE_FILE);
  const staged = tempPath(file);
  try {
    await fs.writeFile(staged, JSON.stringify(state ?? null, null, 2));
    await fs.rename(staged, file);
  } catch (err) {
    await fs.rm(staged, { force: true }).catch(() => undefined);
    throw err;
  }
}
