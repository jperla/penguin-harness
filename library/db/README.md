# @prismshadow/penguin-library-db

## Overview

Single-writer SQLite connection modes, typed expand-only schema contributions, nested savepoints, named migration ledger, and the host {@link Db} capability for L1+.

## Boundary

Connection opening is split across four synchronous entry points over Node's `node:sqlite` `DatabaseSync` so process ownership dictates which side effects are permitted. `openBareDatabase` prepares parent directories (except for `:memory:`) and configures WAL mode, a 5-second `busy_timeout`, and `foreign_keys = ON` without touching schema state. `openDatabase` builds on `openBareDatabase` to apply `SCHEMA_SQL`, run idempotent `ensureColumn` guards for post-release columns, drop the superseded indexes (`idx_usage_session` and the unique `idx_messaging_account`), run the transactional one-time `sessions.last_active_at` backfill, and advance the migration ledger. External processes share the file through narrower openers: `openExistingDatabase` sets `foreign_keys = ON` and `busy_timeout = 5000` with zero DDL or migration work so a newer short-lived CLI cannot mutate schema under a live server's prepared statements (callers verify the file exists first), while `openDatabaseReadOnly` opens with SQLite's `readOnly` flag and `busy_timeout = 5000` so both file creation and writes fail at the driver boundary.

Runtime query access is separated from connection management and table ownership. {@link DbModule} wraps the host-owned `DatabaseSync` handle, validates and executes every typed `DbSchema` contribution attached to {@link DbModule.schemas} via `applySchemas`, and only then publishes {@link Db}. The {@link Db} contract exposes `prepare` and `exec` without `close`, keeping lifetime control with the host while letting L1+ repositories share one synchronous handle. Each `DbSchema` is a list of `SchemaStatement` entries — `SqlStatement` (concrete base class, usable directly as untyped SQL such as views or triggers) and its typed subclasses (`CreateTable`, `AddColumn`, `CreateIndex`, `DropIndex`), plus one-time `ExpandStep` callbacks — without runtime SQL regex parsing. `applySchemas` runs declarative DDL atomically inside a savepoint in safety order (`CreateTable`, then `AddColumn` ignoring SQLite's `duplicate column name:` error, then `CreateIndex`, then `DropIndex`, then any untyped `SqlStatement`) and executes any `ExpandStep`s once through the shared `schema_migrations` ledger. Inverting schema registration through {@link DbModule.schemas} breaks the bootstrap cycle for modules that own their tables (such as {@link ScopeSchema}), whereas `SCHEMA_SQL` keeps baseline server table DDL importable while legacy tables migrate back to their owning domains. For multi-statement atomicity inside or across callers, `withSavepoint` wraps synchronous work in uniquely named SQLite `SAVEPOINT` frames over either {@link Db} or `DatabaseSync`, releasing on return and rolling back on throw while preserving the original error if the enclosing transaction already rolled back.

Schema evolution uses a single `schema_migrations` ledger rather than `PRAGMA user_version`, avoiding numbering collisions across parallel branches while ignoring ledger entries the running build does not declare. `migrate` tracks applied steps by immutable `yyyy-mm-dd-` name (`rowid` records application order); when a database lacks `schema_migrations`, `migrate` creates it (`adopted: true`) and executes every declared step, relying on re-runnable `up` functions to adopt pre-ledger databases safely. Each `Migration` explicitly declares `swapSafe` (expand versus contract) and `down` (or `null` when irreversible): hot-platform boots invoke `migrate` with `swapPath: true` so additive expand steps apply immediately while `swapSafe: false` contract steps remain pending in `deferred` until the runtime's own `openDatabase` restarts. `rollbackTo` is an operator-only, lossy tool outside the swap path that reverts steps in reverse ledger order after verifying the whole range is known and reversible (raising `UnknownMigrationError` or `IrreversibleMigrationError` before running any `down`).

**Non-goals:** No domain table repositories (each repo implements its domain contract inside its own L1+ package over {@link Db}), no connection pooling or asynchronous query driver, no host process lifecycle ownership or `close()` exposure on {@link Db}, no runtime SQL parser or table-drop statement on {@link DbModule.schemas}, no automatic schema rollback when a hot-swapped platform fails to boot, and no reading or writing of `PRAGMA user_version`.

## Invariants

### Host-owned connection lifetime

> {@link Db} publishes only `prepare` and `exec` bound to the single host-owned `DatabaseSync` instance; consumers cannot close or replace the connection.

Allowing L1+ repositories to close the shared handle would invalidate sibling modules' prepared statements and sever persistence mid-process.

### Typed expand-only schema contributions

> Contributions to {@link DbModule.schemas} accept `SqlStatement` (including typed subclasses `CreateTable`, `AddColumn`, `CreateIndex`, `DropIndex`, or direct untyped `SqlStatement` for views/triggers) and `ExpandStep`, executing declaratively inside a savepoint in `CreateTable` -> `AddColumn` -> `CreateIndex` -> `DropIndex` -> other `SqlStatement` order before running deduplicated `ExpandStep`s through `schema_migrations`.

Staging `AddColumn` before `CreateIndex`, `CreateIndex` before `DropIndex`, and tables/columns/indexes before untyped statements (such as views or triggers) keeps upgrades idempotent and order-independent across modules without locking out valid SQLite DDL.

### Non-migrating external access

> Only `openDatabase` runs `SCHEMA_SQL`, column guards, index drops, backfills, and contract migrations; `openExistingDatabase` performs no DDL or migration work, and `openDatabaseReadOnly` rejects both missing files and writes inside SQLite.

Running schema changes from a short-lived CLI or status probe risks mutating tables beneath a live server's prepared statements or silently creating an empty database file.

### Frozen, re-runnable named migrations committed with the ledger

> Migrations are identified solely by immutable names in `schema_migrations` (`PRAGMA user_version` is never read or written), each `up` must be re-runnable, and each step commits in one transaction together with its ledger row.

Editing a shipped step or colliding on version numbers makes parallel branches and adopted databases diverge silently, while committing DDL separately from its ledger row leaves interrupted runs half-applied.

### Expand/contract isolation on hot swaps

> Calling `migrate` with `swapPath: true` skips every `swapSafe: false` contract migration and reports it in `deferred`, leaving narrowing work exclusively to `openDatabase` on restart; `2026-09-16-company-mode-channels` is the sole frozen legacy exception.

Because a failed hot-platform boot reverts the platform rather than the schema, applying a contract migration on the swap path breaks the predecessor platform's queries on rollback.

### All-or-nothing rollback preflight

> `rollbackTo` validates that every migration applied after `target` is declared by the running build and has a non-null `down` before executing any undo, then commits each `down` together with removing its ledger row in reverse application order.

Executing partial undo steps before discovering an unknown or irreversible migration strands the database in an inconsistent intermediate state.
