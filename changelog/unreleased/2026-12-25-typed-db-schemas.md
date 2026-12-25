# Typed expand-only schema statements on `DbModule.schemas`

- **Date:** 2026-12-25
- **Type:** refactor
- **Scope:** `db`, `scope`

[中文版](2026-12-25-typed-db-schemas.zh.md)

Replaced raw SQL strings on `DbModule.schemas` with typed expand-only `SchemaStatement` markers (`CreateTable`, `AddColumn`, `CreateIndex`, `DropIndex`, and `ExpandStep`) and an `applySchemas` runner backed by the existing `schema_migrations` ledger.

## Details

- Added concrete base class `SqlStatement` (usable directly as untyped SQL for views/triggers) with typed subclasses `CreateTable`, `CreateIndex`, `AddColumn`, and `DropIndex`, alongside `ExpandStep`, `isSchemaStatement`, and `applySchemas` in `@prismshadow/penguin-library-db`.
- Updated `DbModule.setup` to validate contributions upfront, run declarative DDL inside a single savepoint in `CreateTable` -> `AddColumn` -> `CreateIndex` -> `DropIndex` -> other `SqlStatement` order, and execute deduplicated `ExpandStep`s once through `schema_migrations`.
- Migrated `ScopeSchema` in `@prismshadow/penguin-library-scope` to typed `CreateTable` and `CreateIndex` declarations while deriving `SCOPE_SCHEMA_SQL` from `SCOPE_SCHEMA`.
