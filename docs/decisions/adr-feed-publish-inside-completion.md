# ADR: A feed publishes inside its job's completion transaction

## Status

Accepted (2026-10-26)

## Context

A generation job produces an immutable CSV file and a `feed_versions` row. Making it public means moving `feed_pointers`, and the conditions that decide whether this particular result may be published at all — lease still held, deadline not passed, record not deleted or blocked, requester and owner `auth_version` unchanged, record revision unchanged — are all evaluated while finishing the job.

## Decision

Publish inside `FeedJobQueue.complete`, in the same transaction that flips the version to `successful`, sets the pointer with a compare-and-set and marks the job `succeeded`. No code path outside that transaction (and the owner's restore) writes `feed_pointers`, and a guard test in the suite fails when a third writer appears.

## Why

Every precondition for publishing is already checked under the record lock in that transaction; a separate publish step would have to re-read and re-verify all of them, and the window between the two commits is exactly the window in which a late, stale or revoked result could reach the public link. One commit also makes the invariant observable: a `succeeded` job with a pointer that does not name its version cannot exist. The reasoning is recorded in `plan-3-3-publish-on-success.md` Design Notes and implemented in commit `9739908`, with the authority and revision gates added in `25ea0d4` and the guard in `7b23d53`.
