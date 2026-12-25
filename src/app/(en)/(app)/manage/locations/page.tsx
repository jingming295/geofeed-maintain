import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { LocationManager } from "@/components/catalog/location-manager";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import { requirePageIdentity } from "@/server/identity/page";
import { loadLocationPage } from "@/server/catalog/page-data";

export const metadata: Metadata = {
  title: "Cities and zipcodes · Geofeed Maintain",
  robots: { index: false, follow: false },
};

// Page gate only. The list and add actions re-check the session inside their own
// authorized transaction; this check never becomes durable authority.
export default async function Page() {
  try {
    await requirePageIdentity("private_read");
  } catch (error) {
    if (error instanceof IdentityFailure) redirect("/identity/login");
    throw error;
  }
  return <LocationManager initial={await loadLocationPage()} />;
}
