# ADR: Version retention marks `deleting`; nothing is physically removed

## Status

Accepted (2026-10-26)

## Context

A record may keep at most five successful feed versions. After the first publish past that limit something must happen to the older rows and their immutable files, and readers may be streaming any of them at the moment a new publish evicts it.

## Decision

Retention, inside the publish transaction, flips every successful version beyond the current one plus the four newest to `state = 'deleting'`. No row and no file is deleted, and nothing reads or restores a `deleting` version. Physical deletion, the read leases that make it safe, and the backup barrier belong to Epic 6.

## Why

Epic 3's implementation default defers GC and the backup barrier, and marking alone gives the retention rule its user-visible behaviour — history stops offering the evicted version — without ever turning a concurrent read into a 404, which is the acceptance criterion that would otherwise need read leases to satisfy. It also keeps restore a pointer write rather than a data migration, because the kept rows remain intact. Recorded in `plan-3-4-feed-history.md` Design Notes and implemented in commit `abbe7ed`.
