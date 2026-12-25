/**
 * Typed expand-only SQL schema markers and runner for `DbModule.schemas`.
 *
 * Each class marks DDL intent at the type level without runtime SQL regex parsing.
 * Table and column drops are deliberately omitted from `SchemaStatement` so boot and
 * hot-swap paths remain expand-only and never destroy user data or break rollbacks.
 */
import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migrations/migration.js";
import { migrate } from "./migrations/runner.js";
import { withSavepoint } from "./savepoint.js";

/** Base class for all typed SQL DDL markers (no runtime regex parsing). */
export abstract class SqlStatement {
  abstract readonly kind: string;
  constructor(readonly sql: string) {}
}

/** Idempotent `CREATE TABLE IF NOT EXISTS ...` DDL statement. */
export class CreateTable extends SqlStatement {
  readonly kind = "create-table" as const;
}

/** Idempotent `CREATE INDEX IF NOT EXISTS ...` DDL statement. */
export class CreateIndex extends SqlStatement {
  readonly kind = "create-index" as const;
}

/**
 * Single `ALTER TABLE ... ADD COLUMN ...` statement, treated as idempotent when SQLite
 * reports `duplicate column name:` (one column per `AddColumn`).
 * New columns must be nullable or carry a `DEFAULT` so hot-swap rollbacks keep writing.
 */
export class AddColumn extends SqlStatement {
  readonly kind = "add-column" as const;
}

/** Idempotent `DROP INDEX IF EXISTS ...` for superseded derived indexes (never data). */
export class DropIndex extends SqlStatement {
  readonly kind = "drop-index" as const;
}

/**
 * One-time expand-only data transform or backfill recorded by immutable `name` in the
 * shared `schema_migrations` ledger.
 */
export class ExpandStep {
  readonly kind = "expand-step" as const;
  constructor(
    readonly name: string,
    readonly up: (db: DatabaseSync) => void,
  ) {}
}

/** Typed expand-only statement accepted by `DbModule.schemas`. */
export type SchemaStatement = CreateTable | CreateIndex | AddColumn | DropIndex | ExpandStep;

/** A domain module's typed schema contribution to `DbModule.schemas`. */
export type DbSchema = readonly SchemaStatement[];

/** Structural runtime guard for `SchemaStatement` (survives cross-bundle class copies). */
export function isSchemaStatement(value: unknown): value is SchemaStatement {
  if (typeof value !== "object" || value === null || !("kind" in value)) return false;
  const v = value as Record<string, unknown>;
  switch (v.kind) {
    case "create-table":
    case "create-index":
    case "add-column":
    case "drop-index":
      return typeof v.sql === "string";
    case "expand-step":
      return typeof v.name === "string" && v.name.length > 0 && typeof v.up === "function";
    default:
      return false;
  }
}

function execAddColumn(db: DatabaseSync, sql: string): void {
  try {
    db.exec(sql);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("duplicate column name:")) return;
    throw err;
  }
}

/**
 * Applies typed expand-only schema contributions to `db` in deterministic safety order:
 * 1. Declarative DDL inside one savepoint: `CreateTable` -> `AddColumn` -> `CreateIndex` -> `DropIndex`.
 * 2. One-time `ExpandStep`s through the shared `schema_migrations` ledger (rejecting duplicate names).
 */
export function applySchemas(db: DatabaseSync, schemas: readonly DbSchema[]): void {
  const tables: CreateTable[] = [];
  const columns: AddColumn[] = [];
  const indexes: CreateIndex[] = [];
  const dropIndexes: DropIndex[] = [];
  const steps: Migration[] = [];
  const seenSteps = new Set<string>();

  for (const schema of schemas) {
    for (const stmt of schema) {
      switch (stmt.kind) {
        case "create-table":
          tables.push(stmt);
          break;
        case "add-column":
          columns.push(stmt);
          break;
        case "create-index":
          indexes.push(stmt);
          break;
        case "drop-index":
          dropIndexes.push(stmt);
          break;
        case "expand-step":
          if (seenSteps.has(stmt.name)) {
            throw new Error(`duplicate ExpandStep '${stmt.name}'`);
          }
          seenSteps.add(stmt.name);
          steps.push({
            name: stmt.name,
            swapSafe: true,
            up: stmt.up,
            down: null,
          });
          break;
      }
    }
  }

  if (tables.length > 0 || columns.length > 0 || indexes.length > 0 || dropIndexes.length > 0) {
    withSavepoint(db, () => {
      for (const s of tables) db.exec(s.sql);
      for (const s of columns) execAddColumn(db, s.sql);
      for (const s of indexes) db.exec(s.sql);
      for (const s of dropIndexes) db.exec(s.sql);
    });
  }

  if (steps.length > 0) {
    migrate(db, steps, { swapPath: true });
  }
}
