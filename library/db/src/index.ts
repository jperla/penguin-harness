/**
 * The server's SQLite database as a library package: the connection, typed expand-only
 * schema primitives, nested savepoints, the named migration ledger, and the `Db` capability.
 * One package, no server or upper-domain dependencies — each L1+ domain library owns its
 * own tables and contributes them through `DbModule.schemas`.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  Interface,
  Module,
  ModuleBootError,
  Opaque,
  Provide,
  type ClassCtx,
  type Problem,
  type Slot,
} from "@prismshadow/penguin-core/kernel";

import {
  AddColumn,
  CreateIndex,
  CreateTable,
  DropIndex,
  ExpandStep,
  SqlStatement,
  applySchemas,
  isSchemaStatement,
  type DbSchema,
  type SchemaStatement,
} from "./schema-sql.js";

export {
  openBareDatabase,
  openDatabase,
  openDatabaseReadOnly,
  openExistingDatabase,
} from "./database.js";
export { ensureColumn } from "./migrations/migration.js";
export type { Migration } from "./migrations/migration.js";
export { withSavepoint } from "./savepoint.js";
export {
  AddColumn,
  CreateIndex,
  CreateTable,
  DropIndex,
  ExpandStep,
  SqlStatement,
  applySchemas,
  isSchemaStatement,
};
export type { DbSchema, SchemaStatement };

/** The SQLite handle (single-writer, one per process). Statements are host objects. */
@Interface()
export abstract class Db {
  abstract prepare(sql: string): Opaque<"StatementSync", ReturnType<DatabaseSync["prepare"]>>;
  abstract exec(sql: string): void;
}

export interface DbSlots {
  /** Typed expand-only schema statements applied before `Db` is published. */
  schemas: Slot<{}, Opaque<"DbSchema", DbSchema>>;
}

function isDbSchema(value: unknown): value is DbSchema {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (!isSchemaStatement(value[i])) return false;
  }
  return true;
}

export interface DbModuleOptions {
  /** Schemas already applied earlier in this same boot (validated but not executed twice). */
  readonly skip?: ReadonlySet<DbSchema>;
  /**
   * Contributing module names (`Contributed.from`) whose schemas run in the plugin phase,
   * after `afterBuiltinSchemas`. Built-in modules and replacements filling built-in slots
   * stay in the built-in phase so `afterBuiltinSchemas` sees their tables.
   */
  readonly pluginModules?: ReadonlySet<string>;
  /**
   * Maps a contributing module name (`Contributed.from`) to its owning top-level plugin
   * module or replacement name so malformed contributions throw an owner-attributed
   * `ModuleBootError` that `bootWithoutUnsatisfied` can leave out cleanly.
   */
  readonly pluginErrorOwners?: ReadonlyMap<string, string>;
  /** Optional host hook run after built-in schemas and before plugin schemas (before `Db` is published). */
  readonly afterBuiltinSchemas?: (db: DatabaseSync) => void;
}

/** Contribute schemas to the host connection before publishing its query capability. */
@Module()
export class DbModule {
  @Provide() db!: Db;
  constructor(
    private readonly raw: DatabaseSync,
    private readonly options?: DbModuleOptions,
  ) {}

  setup(ctx: ClassCtx) {
    const builtin: DbSchema[] = [];
    const plugin: DbSchema[] = [];
    const pluginProblems: Problem[] = [];
    const pluginModules = this.options?.pluginModules;
    const errorOwners = this.options?.pluginErrorOwners;

    for (const { id, from, code } of ctx.contributions.schemas ?? []) {
      if (!isDbSchema(code)) {
        const why = `Expected DbSchema (SchemaStatement[]) for schema '${id}'`;
        const owner = errorOwners?.get(from);
        if (owner !== undefined) {
          pluginProblems.push({
            path: owner === from ? `/${owner}` : `/${owner}/${from}`,
            kind: "mismatch",
            alias: id,
            from: "DbModule",
            method: "schemas",
            why,
          });
          continue;
        }
        throw new TypeError(why);
      }
      if (this.options?.skip?.has(code)) continue;
      if (pluginModules?.has(from)) plugin.push(code);
      else builtin.push(code);
    }

    if (pluginProblems.length > 0) {
      throw new ModuleBootError(
        pluginProblems.map((p) => ("why" in p ? p.why : p.kind)).join("; "),
        pluginProblems,
      );
    }

    if (builtin.length > 0) applySchemas(this.raw, builtin);
    this.options?.afterBuiltinSchemas?.(this.raw);
    if (plugin.length > 0) applySchemas(this.raw, plugin);
    this.db = {
      prepare: this.raw.prepare.bind(this.raw),
      exec: this.raw.exec.bind(this.raw),
    };
  }
}
