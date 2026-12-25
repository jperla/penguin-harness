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

export interface DbModuleOptions {
  /** Schemas already applied earlier in this same boot (validated but not executed twice). */
  readonly skip?: ReadonlySet<DbSchema>;
  /**
   * Maps plugin-contributed schema ids to their owning module name. Plugin schemas run after
   * `afterBuiltinSchemas` (preserving phase ordering across plugins), and malformed plugin
   * contributions raise an owner-attributed `ModuleBootError` so `bootWithoutUnsatisfied` can
   * leave the incompatible plugin out instead of aborting startup.
   */
  readonly pluginSchemaOwners?: ReadonlyMap<string, string>;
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
    const owners = this.options?.pluginSchemaOwners;

    for (const { id, code } of ctx.contributions.schemas ?? []) {
      const owner = owners?.get(id);
      if (!Array.isArray(code) || !code.every(isSchemaStatement)) {
        const why = `Expected DbSchema (SchemaStatement[]) for schema '${id}'`;
        if (owner !== undefined) {
          pluginProblems.push({
            path: `/${owner}`,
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
      if (owner !== undefined) plugin.push(code);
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
