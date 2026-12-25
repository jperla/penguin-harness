/** Scope tables are contributed before Db is published, without depending on Db. */
import { Bind, Component } from "@prismshadow/penguin-core/kernel";
import {
  CreateIndex,
  CreateTable,
  SqlStatement,
  type DbSchema,
} from "@prismshadow/penguin-library-db";

export const SCOPE_SCHEMA: DbSchema = [
  new CreateTable(`
CREATE TABLE IF NOT EXISTS scope_inodes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  uid        TEXT NOT NULL UNIQUE,
  vers       INTEGER NOT NULL DEFAULT 0,
  nlink      INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  deleted_at TEXT
) STRICT;`),
  new CreateTable(`
CREATE TABLE IF NOT EXISTS scope_dentries (
  parent_id  INTEGER NOT NULL REFERENCES scope_inodes(id),
  name       TEXT NOT NULL,
  target_id  INTEGER NOT NULL REFERENCES scope_inodes(id),
  PRIMARY KEY (parent_id, name)
) WITHOUT ROWID, STRICT;`),
  new CreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_scope_dentries_target ON scope_dentries(target_id);`,
  ),
  new CreateTable(`
CREATE TABLE IF NOT EXISTS scope_trash (
  target_id        INTEGER PRIMARY KEY REFERENCES scope_inodes(id),
  former_parent_id INTEGER NOT NULL REFERENCES scope_inodes(id),
  name             TEXT NOT NULL
) STRICT;`),
  new CreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_scope_trash_parent_name ON scope_trash(former_parent_id, name);`,
  ),
  new CreateTable(`
CREATE TABLE IF NOT EXISTS scope_server_identity (
  singleton  INTEGER PRIMARY KEY CHECK (singleton = 1),
  server_id  TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;`),
];

/** Rendered DDL string for direct SQLite test fixtures that do not boot `DbModule`. */
export const SCOPE_SCHEMA_SQL: string = SCOPE_SCHEMA.filter((stmt) => stmt instanceof SqlStatement)
  .map((stmt) => stmt.sql)
  .join("\n");

@Component({
  contributes: {
    "DbModule.schemas": [{ id: "scope.schema" }],
  },
})
export class ScopeSchema {
  @Bind("scope.schema") readonly schema: DbSchema = SCOPE_SCHEMA;
}
