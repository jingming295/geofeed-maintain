import { AppDocument, siteMetadata } from "@/components/app/document";

export const metadata = siteMetadata;

// The public pages in Simplified Chinese. Moving between languages is a whole
// new document, so the browser never reads one language's page as the other's.
export default function ChineseLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return <AppDocument lang="zh-Hans">{children}</AppDocument>;
}
