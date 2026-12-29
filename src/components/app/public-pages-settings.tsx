"use client";

import {
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type SyntheticEvent,
} from "react";
import { useRouter } from "next/navigation";
import {
  ledgerCard,
  noteText,
  sectionLabel,
} from "@/components/app/page-header";
import {
  createSwitchGate,
  isSwitchChoiceKey,
  publicPagesName,
  publicPagesNote,
  publicPagesRow,
  readSwitchReply,
  switchFailed,
  switchUnknown,
  syncLoadedSwitch,
  type SwitchGate,
} from "@/components/app/public-pages-settings-view";
import {
  SegmentedControl,
  SegmentedControlItem,
  SegmentedControlThumb,
} from "@/components/ui/segmented-control";
import { Words } from "@/components/ui/words";
import { call, type ApiCall } from "@/lib/client/api";
import { cn } from "@/lib/utils";

/*
 * Epic 11: the Public pages section of `/admin/settings` (DESIGN.md "Components
 * · Settings page"). One row and a switch that acts at once.
 *
 *   - The thumb goes where it was clicked right away. The note under the row
 *     says how things stand, so it waits for the server's word.
 *   - Whatever ends short of that word puts the thumb back where the server
 *     last had it, and the line under the card says what is known.
 *   - A click while another is being saved is not taken. The switch is held, not
 *     disabled: a disabled control drops the focus.
 */
export function PublicPagesSettings({
  loaded,
}: {
  /** What the page was served with. */
  loaded: { enabled: boolean };
}) {
  const router = useRouter();
  const id = useId();
  const gateRef = useRef<SwitchGate | null>(null);
  const [saved, setSaved] = useState(loaded.enabled);
  const [wanted, setWanted] = useState<boolean | null>(null);
  const [status, setStatus] = useState("");
  const on = wanted ?? saved;

  // A refreshed page says how the switch stands now; another admin may have
  // moved it, even back to where this page first had it. Only a changed value
  // clears stale failure text; an unchanged refresh (such as after a 400) keeps
  // the error visible.
  const [seen, setSeen] = useState(loaded);
  if (seen !== loaded) {
    setSeen(loaded);
    const synced = syncLoadedSwitch({ saved, status }, loaded);
    setSaved(synced.saved);
    if (synced.status !== status) setStatus(synced.status);
  }

  function getGate(): SwitchGate {
    gateRef.current ??= createSwitchGate();
    return gateRef.current;
  }

  async function choose(next: boolean) {
    await getGate().run(async () => {
      setWanted(next);
      setStatus("");
      let reply: ApiCall | null = null;
      try {
        reply = await call("/api/admin/settings/public-pages", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: next }),
        }).catch((): ApiCall | null => null);
        const answer = readSwitchReply(reply);
        if (answer.kind === "saved") setSaved(answer.enabled);
        else setStatus(answer.kind === "failed" ? switchFailed : switchUnknown);
        // The pages fetched ahead still hold the old position. A 401 may be an
        // ended session, which the refreshed page sends to sign-in; a 403 is an
        // admin no more, who finds no page.
        if (
          answer.kind === "saved" ||
          [400, 401, 403].includes(reply?.status ?? 0)
        )
          router.refresh();
      } finally {
        setWanted(null);
      }
    });
  }

  // Neither the choice nor the focus moves.
  const ignore = (event: SyntheticEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const press = (event: SyntheticEvent) => {
    if (wanted !== null || getGate().isBusy()) ignore(event);
  };
  const key = (event: KeyboardEvent) => {
    // A key held down chooses once.
    if (
      isSwitchChoiceKey(event.key) &&
      (event.repeat || wanted !== null || getGate().isBusy())
    )
      ignore(event);
  };
  return (
    <section aria-labelledby={`${id}-name`}>
      <h2 id={`${id}-name`} className={sectionLabel}>
        {publicPagesName}
      </h2>
      <div
        className={cn(
          ledgerCard,
          "mt-3 flex min-h-16 flex-wrap items-center gap-x-7 gap-y-3 px-4 py-3.5",
        )}
      >
        {/* The switch stays on the right down to a 360px phone. */}
        <div className="min-w-0 flex-1 basis-36">
          <p className="text-[13px] leading-[1.5]">{publicPagesRow}</p>
          {/* Both notes fit two lines on a wide window, so the card keeps its
              height when one replaces the other. */}
          <p id={`${id}-note`} className={cn(noteText, "mt-0.5 min-h-[3em]")}>
            <Words>{publicPagesNote(saved)}</Words>
          </p>
        </div>
        <SegmentedControl
          value={on ? "on" : "off"}
          onValueChange={(value) => void choose(value === "on")}
          aria-label={publicPagesName}
          aria-describedby={`${id}-note`}
          onMouseDownCapture={press}
          onClickCapture={press}
          onKeyDownCapture={key}
        >
          <SegmentedControlThumb at={on ? 0 : 1} />
          <SegmentedControlItem value="on" className="h-[28px] px-4">
            On
          </SegmentedControlItem>
          <SegmentedControlItem value="off" className="h-[28px] px-4">
            Off
          </SegmentedControlItem>
        </SegmentedControl>
      </div>
      <div className="min-h-12 pt-2">
        <p role="status" className={noteText}>
          <Words>{status}</Words>
        </p>
      </div>
    </section>
  );
}
