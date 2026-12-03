# ADR: Dictionary apply and prefix writes coordinate on a shared/exclusive advisory lock

## Status

Accepted (2026-11-19)

## Context

Applying an ISO 3166 dictionary sync (`PostgresDictionary.apply` in `src/infra/db/dictionary.ts`) marks retired/restored codes and bumps `revision` and `input_revision` on every non-deleted `user_asns` record that has a routed prefix (`route_active`) referencing a changed code. That `UPDATE user_asns` statement reads the `prefixes` table as of its statement snapshot. Without serialization against concurrent transactions that add, modify, reactivate, or import routed prefixes (and acquire `FOR SHARE` on existing dictionary rows before committing), a prefix write could commit between the apply's bump query and commit—leaving its record unbumped even though it now prints a newly retired or restored code, and allowing an in-flight publish to emit stale bytes with no pending draft notice.

## Decision

Introduce a transaction-scoped PostgreSQL advisory lock helper (`src/infra/db/dictionary-lock.ts`, class ID `194737`, keyed per `current_database()` and `current_schema()`):

- `PostgresDictionary.apply` acquires `dictionaryLockExclusive` (`pg_advisory_xact_lock`) after locking the admin's `users` row and before taking `SHARE ROW EXCLUSIVE` locks on `countries, subdivisions`.
- Every write path that can place a routed prefix onto or off a code acquires `dictionaryLockShared` (`pg_advisory_xact_lock_shared`) after locking its `users` row(s) and before locking `user_asns`, `prefixes`, `cities`, or `zipcodes`: owner location edits and `Replace…` (`src/infra/db/prefixes.ts`), administrator location overrides (`src/infra/db/locations.ts`), route registry refreshes and zero-active confirmations (`src/infra/db/prefix-sync.ts`), and both account-creation and reconciliation transactions in migration import (`src/infra/migration/import.ts`).
- Lock acquisition order across the schema forms a strict DAG: `users` (sorted by UUID) → `dictionaryLock` → dictionary tables (`countries`, `subdivisions`) → `user_asns` → `prefixes` → `cities` → `zipcodes`. Contention beyond the connection's 10-second `lock_timeout` fails cleanly with sanitized `503` (or `409 sync_in_progress` on sync paths) and zero writes.

## Why

Taking shared table locks on `countries` or `subdivisions` across prefix writes is insufficient because foreign-key checks and `FOR SHARE` row reads do not serialize a concurrent bulk scan over `prefixes`, whereas serializing all prefix writes behind an exclusive table lock on `prefixes` would block unrelated tenants during ordinary location edits. A shared/exclusive advisory lock lets concurrent prefix writes run in parallel with zero blocking when no dictionary sync is active, while giving `dictionary.apply` a clean barrier that drains in-flight writes before reading and bumping affected records. Tested in `tests/postgres/{dictionary,prefix-locations,admin-resources,prefix-sync,migration-import}.test.ts`.
