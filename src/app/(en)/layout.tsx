import { AppDocument, siteMetadata } from "@/components/app/document";

export const metadata = siteMetadata;

// The application, the sign-in pages and the English public pages: together in
// one root layout, so signing in moves into the application without a reload.
export default function EnglishLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return <AppDocument lang="en">{children}</AppDocument>;
}
