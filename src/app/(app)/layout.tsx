import {
  AppShell,
  type ShellNavItem,
  type ShellFeed,
} from "@/components/app-shell";
import { PageTurn } from "@/components/app/page-turn";
import { ToastProvider } from "@/components/app/toast";
import { requireAppPage } from "@/server/identity/app-page";
import { loadOverview } from "@/server/overview";

// Every page under this layout is reached only through `requireAppPage`, which
// turns "no session" into the sign-in page and "not yet two-step verified" into
// the verification page. The shell is what gives the application a way around:
// the same destinations exist on every page, filtered by what the account may do.
export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const actor = await requireAppPage();
  const nav: ShellNavItem[] = [
    { href: "/app", label: "Overview" },
    { href: "/manage/asns", label: "My ASNs" },
    { href: "/manage/locations", label: "Locations" },
    ...(actor.user.role === "platform_admin"
      ? [
          { href: "/admin/users", label: "Administration" },
          { href: "/admin/dictionary", label: "Dictionary" },
          { href: "/admin/settings", label: "Settings" },
        ]
      : []),
  ];
  // The sidebar's feed rows come from the same server-side aggregate as the
  // Overview page: version numbers and the cheap pending mark, no client
  // requests. A failed read degrades the section to a state word (`null`),
  // never to fake rows. A blocked record cannot be published, so its row stays
  // quiet — the same rule the sentence's draft count follows.
  const feeds: ShellFeed[] | null = await loadOverview()
    .then((overview) =>
      overview.asns.map((asn) => ({
        asNumber: asn.asNumber,
        publicId: asn.publicId,
        version: asn.version,
        pending: asn.pending && !asn.blocked,
      })),
    )
    .catch(() => null);
  return (
    <AppShell
      email={actor.user.email}
      role={actor.user.role}
      nav={nav}
      feeds={feeds}
    >
      {/* The toast host (story 8.7) renders inside the shell so the Ledger
          scope's motion library (the leave animation and the reduced-motion
          kill switch) covers it, and it survives client-side navigation
          between the app's pages. */}
      <ToastProvider>
        <PageTurn>{children}</PageTurn>
      </ToastProvider>
    </AppShell>
  );
}
