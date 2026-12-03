# ADR: A retired country or region blanks all four feed location columns; one rule serves every surface

## Status

Accepted (2026-11-19)

## Context

When an ISO 3166 sync retires a code (sets `retired_at`), existing prefixes, cities, and zipcodes keep their stored annotations unchanged. When generating the published CSV or previewing pending changes for a prefix whose country or region is retired (`countries.retired_at IS NOT NULL`), only two behaviors are coherent: either blank only the country and region columns while still printing the owner's city and postal code, or blank all four location columns (`cidr,,,,`). Meanwhile, the published feed generator, pending diff view, Overview inspector card, and sparse detail view all format the same geofeed line.

## Decision

When a prefix's country or region is retired, `printedLocation()` (`src/modules/publication/domain/feed.ts`) outputs all four location columns empty (`countryCode`, `region`, `city`, and `postal` all `""`), emitting `cidr,,,,`. When only its subdivision is retired, `region` is emitted empty (`""`) while country/region, city, and postal code print as stored. Restoring the code in a subsequent sync prints the stored values again on the next publish without modifying any prefix row.

Every feed-line surface—the publication worker (`src/infra/db/feed-source.ts`), the Overview pending diff (`src/infra/db/pending-diff.ts`), the inspector card (`src/infra/db/strip-prefix.ts`), and server-assembled Overview reads—must format location columns through `printedLocation()`, guarded statically and behaviorally by `tests/client/printed-location.test.ts` and `tests/postgres/{feed-generate,pending-diff,dictionary}.test.ts`.

## Why

Under RFC 8805, emitting a partial city or postal code without a country fails strict feed validation and signals an indeterminate geolocation rather than an explicit "do not geolocate" row, which RFC 8805 defines as empty location fields across all four columns (`cidr,,,,`). Routing every output surface through `printedLocation()` eliminates silent drift between what the operator previews on Overview and what the worker writes to published files. This superseded an earlier draft that only blanked country and region while retaining city/postal columns.
