"use client";

import { useState } from "react";
import { IntentLink } from "@/components/app/intent-link";
import { ledgerFocus } from "@/components/app/page-header";
import { cn } from "@/lib/utils";

/*
 * The switch between one record's pages. The underline answers the click itself,
 * before the next page has arrived, like the sidebar's pill. Both tabs reserve
 * their bold width (the hidden `after:` copy), so the weight moving from one to
 * the other does not push its neighbour sideways.
 */
export function RecordTabs({
  tabs,
  current,
}: {
  tabs: readonly { key: string; label: string; href: string }[];
  current: string;
}) {
  // Each page mounts its own tabs, so a choice ends when its page arrives.
  const [chosen, setChosen] = useState(current);
  return (
    <nav
      aria-label="This ASN"
      className="mt-6 flex gap-5 border-b border-border text-[13px]"
    >
      {tabs.map((tab) => {
        const active = tab.key === chosen;
        return (
          <IntentLink
            key={tab.key}
            id={`tab-${tab.key}`}
            href={tab.href}
            aria-current={tab.key === current ? "page" : undefined}
            data-label={tab.label}
            onClick={(event) => {
              if (
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              )
                return;
              setChosen(tab.key);
            }}
            className={cn(
              "-mb-px inline-flex flex-col rounded-t-sm border-b-2 pb-2 transition-colors duration-[120ms]",
              "after:invisible after:block after:h-0 after:overflow-hidden after:font-medium after:content-[attr(data-label)]",
              ledgerFocus,
              active
                ? "border-foreground font-medium text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {tab.label}
          </IntentLink>
        );
      })}
    </nav>
  );
}
