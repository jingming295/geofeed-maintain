import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Account · Geofeed Maintain",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

// The sign-in screen is full-bleed and brings its own frame. Every other
// account screen shares the card shell in the (shell) route group.
export default function IdentityLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
