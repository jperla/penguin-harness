/**
 * Typed expand-only schema contributions (`DbModule.schemas` and `applySchemas`).
 *
 * Scenarios:
 * - Given a fresh or pre-existing SQLite connection, when a schema mixes CreateTable,
 *   AddColumn, CreateIndex (on the added column), and DropIndex (for a superseded index) in
 *   arbitrary order, applySchemas runs them in CreateTable -> AddColumn -> CreateIndex ->
 *   DropIndex order and is idempotent on repeated boots.
 * - Given a contribution whose DDL fails mid-way, applySchemas rolls back the entire
 *   declarative savepoint so no earlier table from that batch leaks to disk.
 * - Given ExpandSteps, applySchemas records each in schema_migrations once, skips already-run
 *   names on subsequent boots, tolerates unknown ledger entries left by a newer build after a
 *   hot-swap rollback, and refuses duplicate ExpandStep names before writing anything.
 * - Given a DbModule booted through the kernel, valid typed contributions run before Db is
 *   published (without exposing close), while a malformed contribution fails with TypeError
 *   without executing sibling schemas.
 */
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ClassCtx } from "@prismshadow/penguin-core/kernel";
import {
  AddColumn,
  CreateIndex,
  CreateTable,
  DbModule,
  DropIndex,
  ExpandStep,
  SqlStatement,
  applySchemas,
  openBareDatabase,
  type DbSchema,
} from "../src/index.js";
import { appliedMigrations } from "../src/migrations/index.js";

const openDbs: DatabaseSync[] = [];
function openMem(): DatabaseSync {
  const db = openBareDatabase(":memory:");
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (openDbs.length > 0) openDbs.pop()!.close();
});

const tableNames = (db: DatabaseSync): string[] =>
  (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((r) => r.name);

const indexNames = (db: DatabaseSync): string[] =>
  (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((r) => r.name);

describe("applySchemas", () => {
  it("stages CreateTable -> AddColumn -> CreateIndex -> DropIndex and stays idempotent on re-run", () => {
    const db = openMem();
    db.exec(`
      CREATE TABLE items (id TEXT PRIMARY KEY);
      CREATE INDEX idx_items_old ON items(id);
    `);

    const schema: DbSchema = [
      // Deliberately declared out of execution order to prove phase staging.
      new SqlStatement(
        "CREATE VIEW IF NOT EXISTS tagged_items AS SELECT id, tag FROM items WHERE tag IS NOT NULL;",
      ),
      new DropIndex("DROP INDEX IF EXISTS idx_items_old;"),
      new CreateIndex("CREATE INDEX IF NOT EXISTS idx_items_tag ON items(tag);"),
      new AddColumn("ALTER TABLE items ADD COLUMN tag TEXT DEFAULT 'none';"),
      new CreateTable("CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, tag TEXT);"),
    ];

    expect(schema.every((s) => s instanceof SqlStatement)).toBe(true);
    applySchemas(db, [schema]);
    expect(indexNames(db)).toEqual(["idx_items_tag"]);
    db.prepare("INSERT INTO items (id) VALUES (?)").run("a");
    expect(db.prepare("SELECT id, tag FROM tagged_items").all()).toEqual([
      { id: "a", tag: "none" },
    ]);

    // Re-running on a hot reload or restart leaves existing rows and indexes intact.
    applySchemas(db, [schema]);
    expect(db.prepare("SELECT id, tag FROM items").all()).toEqual([{ id: "a", tag: "none" }]);
    expect(indexNames(db)).toEqual(["idx_items_tag"]);
  });

  it("rolls back the whole declarative batch if any DDL statement fails", () => {
    const db = openMem();
    const broken: DbSchema = [
      new CreateTable("CREATE TABLE IF NOT EXISTS alpha (id TEXT PRIMARY KEY);"),
      new CreateTable("CREATE TABLE INVALID SYNTAX ("),
    ];

    expect(() => applySchemas(db, [broken])).toThrow();
    expect(tableNames(db)).toEqual([]);
  });

  it("runs ExpandSteps once through schema_migrations, tolerates unknown entries, and rejects duplicates", () => {
    const db = openMem();
    let runs = 0;

    const v1: DbSchema = [
      new CreateTable("CREATE TABLE IF NOT EXISTS counters (id TEXT PRIMARY KEY, n INTEGER);"),
      new ExpandStep("demo/2026-12-25-seed", (conn) => {
        runs++;
        conn.prepare("INSERT INTO counters (id, n) VALUES (?, ?)").run("seed", 1);
      }),
    ];

    applySchemas(db, [v1]);
    applySchemas(db, [v1]);
    expect(runs).toBe(1);
    expect(appliedMigrations(db)).toEqual(["demo/2026-12-25-seed"]);

    // Simulate a newer version that ran a step, followed by hot-swap rollback to v1.
    db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)").run(
      "demo/2026-12-26-future",
      "2026-12-26T00:00:00.000Z",
    );
    expect(() => applySchemas(db, [v1])).not.toThrow();

    // Duplicate ExpandStep names across contributions fail before executing any DDL.
    const dupDb = openMem();
    expect(() =>
      applySchemas(dupDb, [
        [
          new CreateTable("CREATE TABLE IF NOT EXISTS untouched (id TEXT PRIMARY KEY);"),
          new ExpandStep("dup/step", () => {}),
        ],
        [new ExpandStep("dup/step", () => {})],
      ]),
    ).toThrow(/duplicate ExpandStep 'dup\/step'/);
    expect(tableNames(dupDb)).toEqual([]);
  });
});

describe("DbModule", () => {
  const ctxWith = (schemas: Array<{ id: string; code: unknown }>): ClassCtx =>
    ({
      contributions: { schemas },
    }) as unknown as ClassCtx;

  it("applies contributed DbSchemas before publishing Db and rejects invalid contributions", () => {
    const db = openMem();
    const mod = new DbModule(db);
    const widgets: DbSchema = [
      new CreateTable("CREATE TABLE IF NOT EXISTS widgets (id TEXT PRIMARY KEY);"),
    ];

    mod.setup(ctxWith([{ id: "widgets.schema", code: widgets }]));
    mod.db.prepare("INSERT INTO widgets (id) VALUES (?)").run("w1");
    expect(mod.db.prepare("SELECT id FROM widgets").all()).toEqual([{ id: "w1" }]);
    expect("close" in mod.db).toBe(false);

    // A malformed contribution fails upfront before any sibling schema runs.
    const badDb = openMem();
    const badMod = new DbModule(badDb);
    expect(() =>
      badMod.setup(
        ctxWith([
          { id: "widgets.schema", code: widgets },
          { id: "bad.schema", code: "CREATE TABLE raw_string_rejected (id TEXT);" },
        ]),
      ),
    ).toThrow(TypeError);
    expect(tableNames(badDb)).toEqual([]);
  });
});
