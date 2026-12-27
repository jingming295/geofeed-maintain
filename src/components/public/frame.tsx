import type { ReactNode } from "react";
import { Mark } from "@/components/app/mark";
import { ledgerFocus } from "@/components/app/page-header";
import { footerLink } from "@/components/public/footer-link";
import { wide } from "@/components/public/wide";
import { buttonVariants } from "@/components/ui/button-variants";
import { frame as english } from "@/content/frame.en";
import { frame as malay } from "@/content/frame.ms";
import { frame as chinese } from "@/content/frame.zh";
import {
  languages,
  legalIds,
  otherVersions,
  pageUrl,
  pageVersion,
  siteUrl,
  type PublicLanguage,
  type PublicPageId,
  type PublicPageVersion,
} from "@/content/public-pages";
import { siteFacts } from "@/content/site-facts";
import type { FrameWords } from "@/content/words";
import { cn } from "@/lib/utils";

/** The words around every public page, in each language. */
export const frames: Record<PublicLanguage, FrameWords> = {
  en: english,
  zh: chinese,
  ms: malay,
};

/** The language of the page a link leads to, where the reader's has none. */
function foreign(id: PublicPageId, language: PublicLanguage) {
  const { language: there } = pageVersion(id, language);
  return there === language ? undefined : languages[there].tag;
}

/** Where the public pages lead, in this language's words. */
export function doors(language: PublicLanguage, origin: string) {
  const { guides, register, signIn, legal } = frames[language];
  const hrefLang = foreign("home", language);
  return {
    home: {
      label: legal.home,
      href: pageUrl(origin, "home", language),
      hrefLang,
    },
    // The landing page's section, which lists them: they have no page of their
    // own.
    guides: {
      label: guides,
      href: pageUrl(origin, "home", language, "guides"),
      hrefLang,
    },
    register: {
      label: register,
      href: siteUrl(origin, "/identity/register"),
      hrefLang,
    },
    // Straight to the application: it sends whoever is not signed in to sign
    // in, and a reader who is signed in never meets the form again.
    signIn: { label: signIn, href: siteUrl(origin, "/app"), hrefLang },
  };
}

/** The same page in another language, by the name it has for itself. */
export function LanguageLink({
  origin,
  version: { language, path },
  className,
}: {
  origin: string;
  version: PublicPageVersion & { language: PublicLanguage };
  className: string;
}) {
  const { tag, name } = languages[language];
  return (
    <a
      href={siteUrl(origin, path)}
      lang={tag}
      hrefLang={tag}
      className={cn(ledgerFocus, className)}
    >
      {name}
    </a>
  );
}

// On a phone everything that can be pressed is 44px high.
const phoneTarget = "max-md:inline-flex max-md:min-h-11 max-md:items-center";
const headerLink = cn("rounded-sm hover:text-foreground", ledgerFocus);

/*
 * What every public page shares (DESIGN.md "公开页"): the way past the header
 * for a keyboard, the header, the footer, and the page itself in between.
 * Drawn on the server alone. Every link inside the site carries the configured
 * origin, never the address the page was opened under: signing in only works
 * there. Plain links, because a public page never opens inside another one.
 */
export function PublicFrame({
  id,
  language,
  origin,
  children,
}: {
  id: PublicPageId;
  language: PublicLanguage;
  origin: string;
  children: ReactNode;
}) {
  const { label, footer } = frames[language];
  const { home, guides, register, signIn } = doors(language, origin);
  const { sourceUrl } = siteFacts();
  const brand = (className?: string) => (
    <a
      href={home.href}
      hrefLang={home.hrefLang}
      aria-label={label.home}
      className={cn(
        "inline-flex items-center gap-2.5 rounded-sm text-[15px] font-semibold tracking-[-0.015em] text-foreground",
        "max-md:min-h-11",
        ledgerFocus,
        className,
      )}
    >
      <Mark />
      <span>
        geofeed
        <span className="font-normal text-ink-tertiary">/maintain</span>
      </span>
    </a>
  );
  const { around: others } = otherVersions(id, language);
  // With two languages to choose from, the header is wider than a phone.
  const inTwoRows = others.length > 1;
  return (
    // `clip`, not `hidden`: hidden would make this the scroll container, and
    // nothing in the page could stay in view while the window scrolls.
    <div className="min-h-svh overflow-clip bg-background text-foreground">
      <a
        href="#main"
        className={cn(
          "absolute left-5 top-3 z-10 inline-flex h-11 shift-out items-center rounded-lg bg-card px-4 text-[14px] font-medium shadow-control focus:shift-none md:left-12",
          ledgerFocus,
        )}
      >
        {label.skip}
      </a>
      <header
        className={cn(
          wide,
          "flex items-center justify-between gap-4 pt-3.5 md:pt-6",
          inTwoRows && "max-md:flex-col max-md:items-start max-md:gap-0",
        )}
      >
        {brand()}
        <nav
          aria-label={label.header}
          className={cn(
            "flex items-center gap-1 text-[15px] text-muted-foreground md:gap-[26px]",
            // Their letters, not the room around them, stand on the margin.
            inTwoRows ? "max-md:-ml-2.5" : "max-md:-mr-2.5",
          )}
        >
          <a
            href={guides.href}
            hrefLang={guides.hrefLang}
            className={cn(headerLink, "max-md:hidden")}
          >
            {guides.label}
          </a>
          {others.map((version) => (
            <LanguageLink
              key={version.language}
              origin={origin}
              version={version}
              className={cn(headerLink, "max-md:px-2.5", phoneTarget)}
            />
          ))}
          <a
            href={signIn.href}
            hrefLang={signIn.hrefLang}
            className={cn(headerLink, "max-md:px-2.5", phoneTarget)}
          >
            {signIn.label}
          </a>
          <a
            href={register.href}
            hrefLang={register.hrefLang}
            className={cn(
              buttonVariants({ variant: "outline" }),
              "h-[34px] px-3.5 text-[14px] max-md:hidden",
            )}
          >
            {register.label}
          </a>
        </nav>
      </header>
      {/* The skip link lands here; the browser draws no frame of its own. */}
      <main id="main" tabIndex={-1} className="outline-none">
        {children}
      </main>
      <footer className="border-t border-border text-[14px] leading-[1.6] text-muted-foreground">
        <div
          className={cn(
            wide,
            "grid gap-x-16 gap-y-6 pb-9 pt-[30px] md:grid-cols-[minmax(0,1fr)_auto] lg:grid-cols-[236px_minmax(0,1fr)_auto]",
          )}
        >
          {/* As tall as a finger needs on a phone, without moving a line. */}
          <div className="max-md:-my-[11px] md:max-lg:col-span-2">
            {brand()}
          </div>
          {/* On a phone, far enough apart that no two links share a place. */}
          <div className="space-y-2 max-md:space-y-6">
            <p>{footer.who}</p>
            <p>{footer.issues}</p>
            <p>{footer.mail}</p>
          </div>
          <nav
            aria-label={label.footer}
            className="grid content-start justify-items-start gap-x-4 max-md:grid-cols-2 md:gap-y-2"
          >
            {legalIds.map((legal) => (
              <a
                key={legal}
                href={pageUrl(origin, legal, language)}
                hrefLang={foreign(legal, language)}
                className={cn(footerLink, phoneTarget)}
              >
                {footer.legal[legal]}
              </a>
            ))}
            <a href={sourceUrl} className={cn(footerLink, phoneTarget)}>
              {footer.code}
            </a>
            {others.map((version) => (
              <LanguageLink
                key={version.language}
                origin={origin}
                version={version}
                className={cn(footerLink, phoneTarget)}
              />
            ))}
          </nav>
        </div>
      </footer>
    </div>
  );
}
