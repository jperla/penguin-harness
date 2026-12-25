# 强类型 `SqlStatement` Schema、域表归属迁回与 `withSavepoint` 事务统一

- **Date:** 2026-12-25
- **Type:** refactor
- **Scope:** `db`, `scope`, `server`

[English](2026-12-25-typed-db-schemas.md)

将 `DbModule.schemas` 的贡献契约从裸 SQL 字符串替换为强类型 `SqlStatement` 标记，把全部业务域建表 DDL 从 `@prismshadow/penguin-library-db` 迁回各自所属 library 包，并将全仓 SQLite 事务统一收口到 `withSavepoint`。

## 细节

- 在 `@prismshadow/penguin-library-db` 中新增具体基类 `SqlStatement`（可直接用于视图、触发器等未分类 SQL）及其强类型子类 `CreateTable`、`CreateIndex`、`AddColumn`、`DropIndex`，配合 `ExpandStep`、`isSchemaStatement` 与 `applySchemas`。
- 更新 `DbModule.setup` 在执行前校验全部贡献，按 `CreateTable` -> `AddColumn` -> `CreateIndex` -> `DropIndex` -> 其余 `SqlStatement` 顺序在单个 savepoint 内执行声明式 DDL，并把去重后的 `ExpandStep` 通过共享 `schema_migrations` 账本一次性落盘。
- 将 `library/db/src/schema.ts` 中全部域表、补列与索引声明迁回 `scope`、`auth`、`setting`、`project`、`model`、`observability`、`trace`、`session`、`agent-api`、`messaging`、`machine` 与 `organization` 各自的 `*Schema` 组件，在 `packages/server` 中统一挂载到 `DbModule.schemas` 并退役 `library/db/src/schema.ts`。
- 将 `library/db`、各域 Repo 与 `packages/server` 布局迁移中残余的裸 `BEGIN` / `COMMIT` / `ROLLBACK` 全部替换为 `withSavepoint`。
