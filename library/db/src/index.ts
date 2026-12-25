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
  Opaque,
  Provide,
  type ClassCtx,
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
  /** Optional host hook run right after `applySchemas` and before `Db` is published. */
  readonly afterSchemas?: (db: DatabaseSync) => void;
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
    const schemas: DbSchema[] = [];
    for (const { id, code } of ctx.contributions.schemas ?? []) {
      if (!Array.isArray(code) || !code.every(isSchemaStatement)) {
        throw new TypeError(`Expected DbSchema (SchemaStatement[]) for schema '${id}'`);
      }
      if (!this.options?.skip?.has(code)) {
        schemas.push(code);
      }
    }
    applySchemas(this.raw, schemas);
    this.options?.afterSchemas?.(this.raw);
    this.db = {
      prepare: this.raw.prepare.bind(this.raw),
      exec: this.raw.exec.bind(this.raw),
    };
  }
}
