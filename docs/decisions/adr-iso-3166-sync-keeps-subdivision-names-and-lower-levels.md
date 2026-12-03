# ADR: ISO 3166 dictionary sync preserves existing subdivision names, lower-level codes, and `XK`

## Status

Accepted (2026-11-18)

## Context

The initial public location dictionary comes from a bundled GeoNames snapshot (`seed/locations.json`, 250 countries/regions and 3,535 subdivisions using admin1 codes such as `DE-BY`, plus Kosovo `XK` and 149 lower-level administrative codes across eight countries including Indonesia's provinces). Comparing the snapshot directly against Debian `iso-codes` (`v4.20.1`) revealed three structural mismatches:

1. Rewriting subdivision names to ISO's localized forms would rename ~1,807 existing subdivisions (e.g., `Bavaria` → `Bayern`), even though RFC 8805 feeds publish only `XX-YYY` codes.
2. Requiring every valid subdivision to have `parent = null` in ISO 3166-2 would retire 149 legitimate lower-level subdivision codes already in the dictionary across `CV`, `DO`, `GQ`, `GW`, `ID`, `IQ`, `KN`, and `MH`.
3. `XK` (Kosovo) is present in the dictionary and published feeds but is omitted from standard ISO 3166-1.

## Decision

In `dictionaryDiff()` (`src/modules/catalog/domain/dictionary.ts`):

- **Existing subdivisions never change names**: adds populate `countries` (added and renamed using `common_name ?? name`) and top-level (`parent === null`) subdivisions not yet in the dictionary, while existing subdivisions always keep their stored names. When restoring a retired subdivision whose ISO name differs, the preview shows `isoName` for information only without writing it.
- **Any ISO 3166-2 hierarchy level keeps existing codes valid**: `parseRelease` validates and keeps every level of `iso_3166-2.json`. Only top-level codes (`parent === null`) are inserted as new subdivisions, while a code is retired only if *no level* of ISO 3166-2 lists it.
- **Permanent exemption for `XK` and soft retirement**: `XK` and `XK-*` are excluded from adds, renames, retirements, and restorations (`keptCountryCode = "XK"`). Codes removed from ISO releases are soft-retired via `retired_at` rather than deleted or auto-migrated, and `locations:seed` refuses to run once a sync row exists (`DictionaryAlreadySyncedError`) while sync refuses unseeded empty dictionaries (`not_seeded`).

## Why

Preserving existing subdivision names avoids disrupting operator mental models across 1,807 regions when public feed output uses only codes. Treating all ISO 3166-2 hierarchy levels as valid avoids falsely retiring 149 active administrative codes (such as Indonesia's provinces) while keeping new picker additions clean at top level. Soft-retiring via `retired_at` preserves foreign-key integrity and existing feed history without silently rewriting operator-chosen locations, while post-sync seed protection ensures retired non-ISO codes are never accidentally restored as active. Guarded by `tests/postgres/dictionary.test.ts`.
