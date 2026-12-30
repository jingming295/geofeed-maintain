# ADR: Public pages resolve switch state dynamically, fail closed, and emit single-origin links with no-store crawler routes

## Status

Accepted (2026-12-25)

## Context

The same Docker image and codebase serve both open public sites and closed private deployments where public pages must remain hidden until an administrator flips the `public_pages_settings` switch on `/admin/settings`. During standalone Next.js builds where `IDENTITY_ORIGIN` is present, routes that do not opt into dynamic rendering are statically baked at build time (permanently locking `/zh` or `/sitemap.xml` to 404). Meanwhile, signed-in authentication endpoints strictly enforce exact `Origin` equality against `IDENTITY_ORIGIN`, Cloudflare may cache 404 responses on Next.js metadata routes that omit `Cache-Control`, and Next.js's default streaming metadata can place `<title>` and `<link rel="canonical">` inside `<body>` rather than `<head>`.

## Decision

Gate every public page, `robots.txt`, `sitemap.xml`, and `/identity/login`'s registration legal note behind a single React-`cache()`d helper `loadPublicSite()` (`src/server/public-site.ts`) that calls `await connection()` outside its `try/catch` block before querying `public_pages_settings` and reading `IDENTITY_ORIGIN`. Any database or configuration failure logs a category-only `switch_unreadable` entry and fails closed to `{ open: false }` (sending anonymous `/` visitors to `/identity/login` and returning 404 on other public URLs); public routes never declare `generateStaticParams`, `revalidate`, `use cache`, `loading.tsx`, or `<Suspense>`. Emit every internal link on public pages as a plain `<a href>` constructed with `siteUrl(origin, path)` from `loadPublicSite()` rather than relative paths, `Host`-header values, or Next.js `<Link>`—except same-document `#…` anchors (such as `#main`, TOC headings, `#sources`, and privacy `#see`), which stay relative fragment links. Implement `src/app/robots.txt/route.ts` and `src/app/sitemap.xml/route.ts` as dynamic route handlers returning `Cache-Control: no-store` on both 404 and 200 responses, and set `htmlLimitedBots: /.*/` in `next.config.ts`.

## Why

Prototype testing on Next.js 16.5.3 standalone builds (`arch-epic-landing-page.md` AD-22 through AD-25; `story-landing-page-plan.md`, commit `2c1ac97`) showed that omitting `connection()` baked `/zh`, `/privacy`, and `/sitemap.xml` as permanent 404s, whereas placing `await connection()` inside `loadPublicSite()` made 60 rapid switch flips take effect immediately without relying on every route remembering `force-dynamic`. Using full canonical `IDENTITY_ORIGIN` URLs on plain `<a>` links prevents visitors arriving via an alias host from staying on that host where auth POSTs fail with 403, and avoids unnecessary Next.js prefetching across root layouts. Hand-written `route.ts` handlers replace Next.js's `robots.ts`/`sitemap.ts` because those omit `Cache-Control` on 404 (causing up to 3-minute Cloudflare caching). Setting `htmlLimitedBots: /.*/` ensures `<head>` metadata arrives in the initial HTML for crawlers and link-preview fetchers rather than streaming after `<body>`.
