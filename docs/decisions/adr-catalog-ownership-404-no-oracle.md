# ADR: Catalog ownership answers 404 for unknown and foreign record ids

## Status

Accepted (2026-10-24)

## Context

Every catalog surface (ASN, prefix, and later city/zipcode) resolves the target record by `(user_id = session actor, id = path/body id)` inside the identity store's authorized transaction. When the record is missing or belongs to another account, the handler can answer either `403 forbidden` or `404 not_found`.

## Decision

Answer `404 not_found` with a byte-identical body for both cases. Never distinguish "unknown id" from "belongs to someone else", and never include the owner or existence in the message. The same rule applies to every future owner-scoped detail route.

## Why

A `403` on a foreign record confirms that the id exists and belongs to somebody, turning the API into an ownership oracle: ids are UUIDv4 and hard to guess today, but the check costs nothing and the rule keeps the surface honest if ids ever become enumerable through another leak. This was decided in the Story 1.3 plan (`plan-1-3-user-prefixes.md`, Design Notes) and enforced in `src/infra/db/prefixes.ts` (`resolveOwnAsn` → `CatalogFailure("not_found")`) with tests asserting identical bodies for foreign and unknown ids (`tests/postgres/prefixes.test.ts`, "foreign, unknown and malformed asnId never leak ownership"). Story 1.4's revocation suite reuses the same contract.
