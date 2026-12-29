# ADR: Public content and site facts live in TypeScript/TSX modules, with MailAddress and a schema-locked privacy test

## Status

Accepted (2026-12-28)

## Context

The public site comprises a bilingual landing page, four bilingual guides, a trilingual privacy notice, and bilingual terms of use whose factual claims must stay aligned with the database schema, retention jobs, cookies, browser storage, and site-specific operator details. The repository's Docker publish workflow (`.github/workflows/docker-publish.yml`) skips `docs/**` and `**/*.md` paths, Cloudflare Email Address Obfuscation rewrites unprotected addresses in HTML into `[email protected]` plus a script, and self-hosted operators need a single place to change operator, hosting, mail-provider, and proxy disclosures without editing prose across three languages.

## Decision

Keep the canonical public-page catalog (`src/content/public-pages.ts`, pure data with no React/Next/DB imports), all public copy (`src/content/*.tsx`), and all site-specific operator facts (`siteFacts()` in `src/content/site-facts.ts`) inside TypeScript/TSX modules rather than Markdown files or runtime environment variables. Render the site's contact email exclusively through `MailAddress` (`src/components/public/mail-address.tsx`), which emits `<!--email_off--><a href="mailto:...">...</a><!--/email_off-->` via `dangerouslySetInnerHTML`. Enforce a bidirectional automated contract in `tests/client/privacy-notice.test.ts` that maps every table and column in `src/infra/db/schema.ts`, every cookie, browser storage key, and retention constant in code/systemd units to the privacy notice so any new stored field or unbacked claim fails `npm run test:client`.

## Why

Recorded across `arch-epic-landing-page.md` (AD-27, AD-29, AD-30), `story-landing-page-plan.md` (commit `2c1ac97`), `story-guides-plan.md` (commit `24b7d4d`), `story-privacy-and-terms-plan.md` (commit `66a67b4`), and `story-go-live-plan.md` (commit `7c2fd9d`): keeping content in `.tsx` avoids adding a Markdown pipeline, guarantees TypeScript exhaustiveness across page languages, and ensures content edits trigger Docker image builds instead of being ignored by `**/*.md` path filters. Centralizing operator facts in `siteFacts()` with typed `OpenFact` placeholders lets missing disclosures render visible markers before go-live and gives self-hosters one function to edit. Because React strips HTML comments during rendering, `MailAddress` uses `dangerouslySetInnerHTML` as the sole output point for `<!--email_off-->` without maintaining an external Cloudflare no-transform URL list. The bidirectional schema-to-notice test turns privacy accuracy into a build-time invariant so future database migrations cannot silently leave the privacy notice out of date.
