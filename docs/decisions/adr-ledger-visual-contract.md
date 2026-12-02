# ADR: The Ledger visual contract replaces the macOS direction

## Status

Accepted (2026-11-02)

## Context

The application shipped with a macOS-Tahoe-inspired design contract (root `DESIGN.md`, glass materials, `#f2f2f7` canvas, system blue `#007aff`). A design study produced eleven app-shell candidates; the operator selected "01 Ledger" — a warm-paper editorial style whose stance is "the feed is the product": one sentence of state, the address space drawn as it is, pending changes shown as the RFC 8805 lines they will publish.

## Decision

The Ledger warm-paper palette and interaction system (`ux-ledger-app-shell/DESIGN.md` + `EXPERIENCE.md`) become the application-wide visual contract; the root `DESIGN.md` is replaced by that spine, tokens land in `src/app/globals.css`, and the `/design` study routes are removed once implementation lands. Glass/blur materials and desktop-window chrome are explicitly rejected.

## Why

The user selected the Ledger study and confirmed the direction on 2026-10-31 ("不再走 macOS UI"; "实现按设计稿"), later approving the spine pair as the replacement for the root contract. Implemented in story 8.1 (commit `dbbc698`), study removal in 8.8 (commit `6c48981`); the spine survives as the canonical contract so future slices resolve against one source.
