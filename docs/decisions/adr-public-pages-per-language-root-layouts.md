# ADR: Public pages use per-language root layout groups with experimental globalNotFound

## Status

Accepted (2026-12-25)

## Context

Adding Simplified Chinese (`/zh`, `/zh/guides/*`, `/zh/privacy`, `/zh/terms`) and Malay (`/ms/privacy`) public pages alongside the existing English application required `<html lang="...">` on every response to match the page language (`en`, `zh-Hans`, `ms`) without changing any existing URL, breaking the client-side transition from `/identity/login` into `/app`, or violating existing repository guard tests (`tests/postgres/public-bypass.test.ts` forbids Next.js rewrites and redirects; `tests/client/legacy-retired.test.ts` forbids catch-all routes). Moving the single root `src/app/layout.tsx` into route groups also removes any shared root layout above unknown URLs, which would otherwise fall back to Next.js's default unstyled 404 page.

## Decision

Split `src/app/` into three per-language root layout route groups—`src/app/(en)/layout.tsx`, `src/app/(zh)/layout.tsx`, and `src/app/(ms)/layout.tsx`—each rendering the shared `AppDocument` (`src/components/app/document.tsx`) with its respective `lang` attribute, theme bootstrap script, and `globals.css`. Keep `/`, `/identity/*`, and `(app)/*` together inside `(en)/` so login-to-app navigation stays inside one root layout, place Chinese pages under `(zh)/zh/` and Malay pages under `(ms)/ms/`, and place a `not-found.tsx` in each language group. Enable `experimental.globalNotFound: true` in `next.config.ts` and render `src/app/global-not-found.tsx` using `AppDocument` + `NotFoundPage` for URLs that match no route group.

## Why

Verified in a standalone Next.js 16.5.3 prototype before implementation (`arch-epic-landing-page.md` AD-19 & AD-20; `story-landing-page-plan.md`, commit `2c1ac97`; extended for Malay in `story-privacy-and-terms-plan.md`, commit `66a67b4`): per-language root layouts guarantee accurate `<html lang>` on initial HTML without adding per-request `proxy.ts` middleware overhead, without forbidden `[lang]` rewrites, and without forcing a full-page reload when signing in to `/app`. Setting `lang` only on an inner container would leave `<html lang="en">` wrong on non-English pages. Using `experimental.globalNotFound` avoids forbidden catch-all routes while keeping unknown URLs on the Ledger 404 page (`noindex`); if Next.js later removes or renames that flag, unknown URLs still return 404 and `tests/browser/public-pages.ts` flags the regression immediately.
