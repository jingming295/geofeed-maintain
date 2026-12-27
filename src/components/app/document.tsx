import type { Metadata } from "next";
import { ThemeBoot } from "@/components/app/theme-boot";
import { themeScript } from "@/lib/client/theme";
import "@/app/globals.css";

/** What a page is called when it says nothing of its own. */
export const siteMetadata: Metadata = {
  title: "Geofeed Maintain",
  description: "Maintain geofeed for your ASNs",
};

/*
 * The document every page is drawn in, from <html> to <body>. Each language
 * has a root layout of its own, because that is where <html lang> is written,
 * and the page for unknown URLs has no layout at all. All of them use this, so
 * the appearance script and the styles are the same on every page.
 */
export function AppDocument({
  lang,
  children,
}: Readonly<{
  lang: "en" | "zh-Hans" | "ms";
  children: React.ReactNode;
}>) {
  return (
    <html lang={lang} suppressHydrationWarning>
      <head>
        {/* The appearance this browser chose (Light, Dark, or System, which
            follows the device), applied before the first paint on every page,
            sign-in included. The script writes `class` and `data-theme` on
            <html> before React hydrates, hence `suppressHydrationWarning`. */}
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="h-full antialiased">
        {/* The same for a page React draws whole in the browser. First, so
            the theme is there before any other effect on the page. */}
        <ThemeBoot />
        {children}
      </body>
    </html>
  );
}
