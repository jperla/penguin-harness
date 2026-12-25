# `DbModule.schemas` 改用强类型纯增量 Schema 语句

- **Date:** 2026-12-25
- **Type:** refactor
- **Scope:** `db`, `scope`

[English](2026-12-25-typed-db-schemas.md)

将 `DbModule.schemas` 的贡献契约从裸 SQL 字符串替换为强类型、纯增量的 `SchemaStatement` 标记类（`CreateTable`、`AddColumn`、`CreateIndex`、`DropIndex`、`ExpandStep`），并由 `applySchemas` 复用既有 `schema_migrations` 账本执行。

## 细节

- 在 `@prismshadow/penguin-library-db` 中新增具体基类 `SqlStatement`（可直接用于视图、触发器等未分类 SQL）及其强类型子类 `CreateTable`、`CreateIndex`、`AddColumn`、`DropIndex`，配合 `ExpandStep`、`isSchemaStatement` 与 `applySchemas`。
- 更新 `DbModule.setup` 在执行前校验全部贡献，按 `CreateTable` -> `AddColumn` -> `CreateIndex` -> `DropIndex` -> 其余 `SqlStatement` 顺序在单个 savepoint 内执行声明式 DDL，并把去重后的 `ExpandStep` 通过共享 `schema_migrations` 账本一次性落盘。
- 将 `@prismshadow/penguin-library-scope` 中的 `ScopeSchema` 迁至 `CreateTable` / `CreateIndex` 声明，并由 `SCOPE_SCHEMA` 派生 `SCOPE_SCHEMA_SQL`。
