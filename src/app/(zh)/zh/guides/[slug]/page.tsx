import "server-only";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { GuidePage } from "@/components/public/guides";
import { guideAt } from "@/content/public-pages";
import { loadPublicSite, publicMetadata } from "@/server/public-site";

type Props = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const id = guideAt((await params).slug);
  return id ? publicMetadata(id, "zh") : {};
}

// A guide in Simplified Chinese. Which ones there are, and at what address, the
// list of public pages says; any other address is as unknown as while they are
// closed.
export default async function ChineseGuide({ params }: Props) {
  const id = guideAt((await params).slug);
  if (!id) notFound();
  const site = await loadPublicSite();
  if (!site.open) notFound();
  return <GuidePage id={id} language="zh" origin={site.origin} />;
}
