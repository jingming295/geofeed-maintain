import { AppDocument, siteMetadata } from "@/components/app/document";
import { NotFoundPage } from "@/components/app/not-found";

export const metadata = siteMetadata;

// Unknown URLs. With a root layout per language Next.js cannot tell which one
// such a URL belongs to, so this draws the whole document itself
// (`experimental.globalNotFound`).
export default function GlobalNotFound() {
  return (
    <AppDocument lang="en">
      <NotFoundPage />
    </AppDocument>
  );
}
