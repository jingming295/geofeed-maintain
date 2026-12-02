import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { AdminUsers } from "@/components/catalog/admin-users";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import { requirePageIdentity } from "@/server/identity/page";

export const metadata: Metadata = {
  title: "Users · Administration · Geofeed Maintain",
  robots: { index: false, follow: false },
};

// Page gate only. The directory and every write re-check the admin capability
// inside their own authorized transaction; this check never becomes durable
// authority, so a role removed after the render denies the next request.
export default async function Page() {
  try {
    await requirePageIdentity("admin");
  } catch (error) {
    if (error instanceof IdentityFailure) {
      // A signed-in non-administrator must not learn that this page exists.
      if (error.code === "forbidden") notFound();
      redirect("/identity/login");
    }
    throw error;
  }
  return <AdminUsers />;
}
