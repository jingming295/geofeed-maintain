import type { Metadata } from "next";
import type { ReactNode } from "react";
import { notFound, redirect } from "next/navigation";
import { PageHeader } from "@/components/app/page-header";
import { AdminDictionary } from "@/components/catalog/admin-dictionary";
import { dictionaryHeadline } from "@/components/catalog/dictionary-view";
import { Words } from "@/components/ui/words";
import type { DictionaryState } from "@/modules/catalog/ports/dictionary";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import { loadDictionaryState } from "@/server/catalog/page-data";
import { requirePageIdentity } from "@/server/identity/page";

export const metadata: Metadata = {
  title: "Dictionary · Administration · Geofeed Maintain",
  robots: { index: false, follow: false },
};

// The release stays on one line ("iso-codes 4.20.1."): a phone would otherwise
// break the sentence at the name's hyphen.
function sentence(title: string, version: string | null): ReactNode {
  const at = version === null ? -1 : title.indexOf(`iso-codes ${version}`);
  if (at < 0) return title;
  return (
    <Words className="block">
      {title.slice(0, at)}
      <span className="whitespace-nowrap">{title.slice(at)}</span>
    </Words>
  );
}

/*
 * Epic 10 story 1: which iso-codes release the country and subdivision
 * dictionary follows, when it was last synced and by whom, and the card that
 * checks for and applies the next one (DESIGN.md "Components · Dictionary
 * page"). The page itself writes nothing: Check and Apply are client calls to
 * `/api/admin/dictionary/*`, which re-check the admin capability in their own
 * transactions; an apply then refreshes this page.
 */
export default async function Page() {
  // Page gate only. The version read, Check and Apply each re-check the admin
  // capability inside their own authorized transaction; this check never
  // becomes durable authority.
  let state: DictionaryState | null;
  try {
    await requirePageIdentity("admin");
    state = await loadDictionaryState();
  } catch (error) {
    if (error instanceof IdentityFailure) {
      // A signed-in non-administrator must not learn that this page exists.
      if (error.code === "forbidden") notFound();
      redirect("/identity/login");
    }
    throw error;
  }
  const headline = dictionaryHeadline(state);
  return (
    <section>
      <PageHeader
        title={sentence(headline.title, state?.version ?? null)}
        note={headline.note}
      />
      <AdminDictionary />
    </section>
  );
}
