import Link from "next/link";
import { ledgerFocus } from "@/components/app/page-header";
import { cn } from "@/lib/utils";

/*
 * The one page for a URL that leads nowhere, on every route group and for
 * unknown URLs. Its words are English whatever the page around it says.
 */
export function NotFoundPage() {
  return (
    <div
      lang="en"
      className="flex min-h-svh flex-col items-center justify-center gap-4 p-6"
    >
      <h1 className="text-2xl font-semibold">404</h1>
      <p className="text-sm text-muted-foreground">Page not found.</p>
      <Link
        href="/"
        className={cn(
          "rounded-sm text-sm underline underline-offset-4",
          ledgerFocus,
        )}
      >
        Back to home
      </Link>
    </div>
  );
}
