# Typed `SqlStatement` schemas, domain table ownership, and `withSavepoint` unification

- **Date:** 2026-12-25
- **Type:** refactor
- **Scope:** `db`, `scope`, `server`

[中文版](2026-12-25-typed-db-schemas.zh.md)

Replaced raw SQL strings on `DbModule.schemas` with typed `SqlStatement` markers, migrated all domain table DDL out of `@prismshadow/penguin-library-db` into their owning library packages, and unified all SQLite transactions onto `withSavepoint`.

## Details

- Added concrete base class `SqlStatement` (usable directly as untyped SQL for views/triggers) with typed subclasses `CreateTable`, `CreateIndex`, `AddColumn`, and `DropIndex`, alongside `ExpandStep`, `isSchemaStatement`, and `applySchemas` in `@prismshadow/penguin-library-db`.
- Updated `DbModule.setup` to validate contributions upfront, run declarative DDL inside a single savepoint in `CreateTable` -> `AddColumn` -> `CreateIndex` -> `DropIndex` -> other `SqlStatement` order, and execute deduplicated `ExpandStep`s once through `schema_migrations`.
- Migrated all domain table, column, and index definitions out of `library/db/src/schema.ts` into typed `*Schema` components across `scope`, `auth`, `setting`, `project`, `model`, `observability`, `trace`, `session`, `agent-api`, `messaging`, `machine`, and `organization`, mounted on `DbModule.schemas` in `packages/server` and retired `library/db/src/schema.ts`.
- Replaced every remaining raw `BEGIN` / `COMMIT` / `ROLLBACK` transaction across `library/db`, domain repositories, and `packages/server` layout migration with `withSavepoint`.
