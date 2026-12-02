# ADR: Overview reads are server-assembled, with uniform 404s at the store layer

## Status

Accepted (2026-11-02)

## Context

Story 8.5 (per-prefix inspector data) and 8.6 (precise pending diff) need record-scoped reads on the `/app` page. The existing surfaces (asn-manager, prefix-manager) fetch through HTTP handlers, and the plan for 8.6 originally spoke of an "endpoint" returning uniform 404s.

## Decision

No standalone HTTP endpoints were added for these reads: the `/app` server components call `PostgresStripPrefix` / `PostgresPendingDiff` directly inside `authorizedRead` transactions, and the "other people's or unknown records answer a byte-identical not_found" guarantee is asserted at the store layer (`tests/postgres/strip-prefix.test.ts`, `pending-diff.test.ts`).

## Why

The reads serve exactly one page and already travel through the session-derived authorized transaction; a public HTTP surface would add an existence-oracle risk and request volume for no consumer. The user ratified the wording deviation during story 8.6 ("端点" was leftover phrasing; store-level uniformity accepted, recorded in plan-8-6's triage log).
