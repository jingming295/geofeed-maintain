import type { Metadata } from "next";
import { ThemeBoot } from "@/components/app/theme-boot";
import { Toaster } from "@/components/ui/sonner";
import { themeScript } from "@/lib/client/theme";
import "./globals.css";

export const metadata: Metadata = {
  title: "Geofeed Maintain",
  description: "Maintain geofeed for your ASNs",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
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
        <Toaster richColors position="top-center" />
      </body>
    </html>
  );
}
