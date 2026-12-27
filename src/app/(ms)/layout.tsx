import { AppDocument, siteMetadata } from "@/components/app/document";

export const metadata = siteMetadata;

// The public pages in Malay: so far the privacy notice alone, which the law
// wants in the national language too.
export default function MalayLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return <AppDocument lang="ms">{children}</AppDocument>;
}
