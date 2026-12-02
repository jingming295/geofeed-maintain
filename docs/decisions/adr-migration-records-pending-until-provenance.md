# ADR: Migration-imported records stay pending until the first real publish

## Status

Accepted (2026-11-02)

## Context

The migration import (`src/infra/migration/feeds.ts`) publishes a legacy feed by writing a `feed_versions` row and switching `feed_pointers`, but it never creates a `feed_jobs` row — the import is not a generation, so there is no producing job whose `record_revision` could be compared against the record's current `revision`.

## Decision

A record whose pointed version has no succeeded producing job is treated as **pending** by the cheap mark (`src/infra/db/overview.ts`, `rowToAsn`: `pending: !published || record_revision !== revision`), so migration-imported records show a draft mark and a waiting card until the owner's first real publish creates the job and establishes provenance.

## Why

The legacy bytes were never verified against the imported annotations, so "the published file matches what a publish would produce now" is exactly the claim that cannot be made; the first real publish reconciles it and permanently clears the mark. The alternative — treating a missing job as matching — would silently hide real post-migration annotation changes. Decided during story 8.3 (plan-8-3, commit `c160ace`), documented in `draft-detection.md` §两级判定.
