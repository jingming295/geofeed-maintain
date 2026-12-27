"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { IconButton } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/*
 * The public feed link's copy control (story 8.5, FR-L12). The URL is
 * server-rendered from IDENTITY_ORIGIN — the client never reassembles it from
 * `window.location` — so this component only writes the given text to the real
 * clipboard and confirms inline for 1.2s. A rejected write keeps the original
 * icon: no fake confirmation. A blocked record keeps the control visible but
 * inert (EXPERIENCE · State Patterns: blocked disables the link, it does not
 * hide it): no handler, `aria-disabled`, and a title saying why.
 */

// The same qualified focus indicator as the strip (DESIGN · Button).
const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:ring-[6px] focus-visible:ring-accent-soft";

export function FeedUrlCopy({
  id,
  url,
  disabled = false,
}: {
  id?: string;
  url: string;
  disabled?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const copy = () => {
    if (disabled) return;
    // No clipboard API (or none yet usable): never enter the chain, never
    // show a confirmation that did not happen.
    if (typeof navigator.clipboard?.writeText !== "function") return;
    void navigator.clipboard
      .writeText(url)
      .then(() => {
        setCopied(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1200);
      })
      .catch(() => {
        // Failure keeps the original icon; never a fake confirmation.
      });
  };

  return (
    <IconButton
      id={id}
      onClick={disabled ? undefined : copy}
      aria-disabled={disabled}
      hint={disabled ? "Unavailable while blocked" : undefined}
      name={
        disabled
          ? "Public link unavailable while blocked"
          : copied
            ? "Public link copied"
            : "Copy the public link"
      }
      className={cn(
        "inline-flex size-6 shrink-0 items-center justify-center rounded-[6px] text-muted-foreground transition-colors duration-[120ms] hover:bg-hover-wash hover:text-foreground",
        disabled &&
          "cursor-not-allowed text-ink-tertiary hover:bg-transparent hover:text-ink-tertiary",
        copied && "text-success",
        focusRing,
      )}
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </IconButton>
  );
}
