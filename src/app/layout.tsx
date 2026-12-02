import type { Metadata } from "next";
import { Toaster } from "@/components/ui/sonner";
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
        {/* Follow the system appearance, exactly like a native app. */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "(()=>{const q=matchMedia('(prefers-color-scheme: dark)');const a=()=>document.documentElement.classList.toggle('dark',q.matches);a();q.addEventListener('change',a);})();",
          }}
        />
      </head>
      <body className="h-full antialiased">
        {children}
        <Toaster richColors position="top-center" />
      </body>
    </html>
  );
}
