"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ledgerCard, noteText } from "@/components/app/page-header";
import {
  applyBody,
  applyOutcome,
  checkOutcome,
  confirmationNote,
  previewSummary,
  usageLine,
  type DictionaryPreview,
  type RestoredEntry,
  type RetiredEntry,
} from "@/components/catalog/dictionary-view";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { Name, Words, type Blocks } from "@/components/ui/words";
import { call, type ApiCall } from "@/lib/client/api";
import {
  dictionaryConfirmLabel,
  dictionaryCurrentMessage,
  dictionaryIsoNameText,
} from "@/modules/catalog/messages";
import { cn } from "@/lib/utils";

/*
 * Epic 10 stories 1 and 2: the `/admin/dictionary` card (DESIGN.md "Components
 * · Dictionary page"). "Check for updates" asks the server to download and
 * validate the newest official iso-codes release and preview what a sync would
 * write, each code to retire with what uses it and the records the apply would
 * give a pending change; "Apply" sends back exactly that preview's version,
 * digest and counts (and the operator's confirmation when the preview asks for
 * one), and the server writes it or nothing. The page header is the server's:
 * after an apply the page is refreshed, so the version and "by" come from the
 * sync row, never from this card. Only the server's answer decides what the
 * status line says.
 */

type Busy = "checking" | "applying" | null;

function post(path: "check" | "apply", body: unknown): Promise<ApiCall> {
  return call(`/api/admin/dictionary/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// sign | code | name: the code column fits `TW-CHA`, and a long name wraps
// instead of widening the card (no horizontal scroll at 390px).
const row = "grid grid-cols-[1ch_7ch_minmax(0,1fr)] gap-x-[1.5ch] px-4";

/** One group of rows in the preview, under its own label. */
function Group({
  label,
  size,
  children,
}: {
  label: string;
  size: number;
  children: Blocks;
}) {
  const labelId = useId();
  if (size === 0) return null;
  return (
    <li>
      {/* `relative`: the name scrolls with the list, and does not make the page
          as long as the list is. */}
      <span className="relative">
        <Name id={labelId}>{label}</Name>
      </span>
      <Words
        as="p"
        className="px-4 pb-0.5 pt-2 font-sans text-[11.5px] text-muted-foreground"
      >
        {label} · <span className="font-mono tabular-nums">{size}</span>
      </Words>
      <ul aria-labelledby={labelId}>{children}</ul>
    </li>
  );
}

function Added({ code, name }: { code: string; name: string }) {
  return (
    <li className={cn(row, "bg-plus-wash")}>
      <span aria-hidden="true" className="select-none text-draft-ink">
        +
      </span>
      <span>{code}</span>
      <span className="[overflow-wrap:anywhere]">{name}</span>
    </li>
  );
}

function Renamed({
  code,
  from,
  to,
}: {
  code: string;
  from: string;
  to: string;
}) {
  return (
    <li className={row}>
      <span aria-hidden="true" />
      <span>{code}</span>
      <Words className="[overflow-wrap:anywhere]">
        <span className="sr-only">renamed from </span>
        <span className="bg-minus-wash text-muted-foreground line-through decoration-foreground/25">
          {from}
        </span>
        <span aria-hidden="true" className="text-ink-tertiary">
          {" → "}
        </span>
        <span className="sr-only"> to </span>
        {to}
      </Words>
    </li>
  );
}

/**
 * A subdivision to restore, under the dictionary's name, which the sync keeps.
 * When ISO names it differently, ISO's name follows in ink-secondary after a
 * margin a screen reader hears as a comma ("Kwai Tsing District, ISO: Kwai
 * Tsing").
 */
function Restored({ code, name, isoName }: RestoredEntry) {
  return (
    <li className={cn(row, "bg-plus-wash")}>
      <span aria-hidden="true" className="select-none text-draft-ink">
        +
      </span>
      <span>{code}</span>
      <Words className="[overflow-wrap:anywhere]">
        {name}
        {isoName ? (
          <>
            <span className="sr-only">, </span>
            <span className="ml-[1.5ch] text-muted-foreground">
              {dictionaryIsoNameText(isoName)}
            </span>
          </>
        ) : null}
      </Words>
    </li>
  );
}

/**
 * A code to retire: its name struck through, then what still uses it. The gap
 * between the two is only a margin, so a screen reader hears a comma there
 * ("Kwai Tsing District, used by 9 prefixes (9 routed)") instead of one run-on
 * word.
 */
function Retired({ code, name, ...usage }: RetiredEntry) {
  return (
    <li className={row}>
      <span aria-hidden="true" className="select-none text-muted-foreground">
        −
      </span>
      <span>{code}</span>
      <Words className="[overflow-wrap:anywhere]">
        <span className="bg-minus-wash text-muted-foreground line-through decoration-foreground/25">
          {name}
        </span>
        <span className="sr-only">, </span>
        <span className="ml-[1.5ch] text-muted-foreground">
          {usageLine(usage)}
        </span>
      </Words>
    </li>
  );
}

export function AdminDictionary() {
  const router = useRouter();
  const [busy, setBusy] = useState<Busy>(null);
  const [preview, setPreview] = useState<DictionaryPreview | null>(null);
  // The operator's confirmation of a large retirement: one per preview, so a
  // new check, a Cancel or a spent preview clears it.
  const [confirmed, setConfirmed] = useState(false);
  const [message, setMessage] = useState("");
  const listNameId = useId();
  const confirmId = useId();
  const confirmNoteId = useId();
  // Single flight: a double click cannot start a second request, and nothing
  // a re-render does can race this guard.
  const working = useRef(false);
  const checkButton = useRef<HTMLButtonElement>(null);
  const applyButton = useRef<HTMLButtonElement>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  // The buttons stand down while the server answers, which drops keyboard
  // focus. Once they stand up again, focus goes where the next step is: the
  // preview after a check that found changes, Apply after a failed apply that
  // left the preview, and Check for updates otherwise.
  const refocus = useRef<"preview" | "apply" | "check" | null>(null);

  useEffect(() => {
    if (busy !== null || !refocus.current) return;
    const target = {
      preview: previewHeading,
      apply: applyButton,
      check: checkButton,
    }[refocus.current].current;
    refocus.current = null;
    (target ?? checkButton.current)?.focus();
  }, [busy, preview]);

  async function check() {
    if (working.current) return;
    working.current = true;
    setBusy("checking");
    setMessage("");
    let reply: ApiCall | null;
    try {
      reply = await post("check", {});
    } catch {
      reply = null;
    }
    const outcome = checkOutcome(reply);
    // A new preview or none at all: either way, nothing is confirmed yet.
    setConfirmed(false);
    if (outcome.kind === "preview") {
      setPreview(outcome.preview);
      refocus.current = "preview";
    } else {
      setPreview(null);
      setMessage(
        outcome.kind === "current" ? dictionaryCurrentMessage : outcome.message,
      );
      refocus.current = "check";
      if (outcome.kind === "failed" && outcome.refresh) router.refresh();
    }
    working.current = false;
    setBusy(null);
  }

  async function apply() {
    if (working.current || !preview) return;
    if (preview.needsConfirmation && !confirmed) return;
    working.current = true;
    setBusy("applying");
    setMessage("");
    let reply: ApiCall | null;
    try {
      reply = await post("apply", applyBody(preview, confirmed));
    } catch {
      reply = null;
    }
    const outcome = applyOutcome(reply, preview.version);
    setMessage(outcome.message);
    if (outcome.clear) {
      setPreview(null);
      setConfirmed(false);
    }
    refocus.current = outcome.clear ? "check" : "apply";
    // The header's version and "by" are the sync row's: the server renders
    // them again, and this card (and its status line) stays mounted.
    if (outcome.refresh) router.refresh();
    working.current = false;
    setBusy(null);
  }

  function cancel() {
    if (working.current) return;
    setPreview(null);
    setConfirmed(false);
    setMessage("");
    refocus.current = "check";
  }

  const confirmNote = preview ? confirmationNote(preview) : null;

  return (
    <div className="mt-8 max-w-[760px]">
      <div
        aria-busy={busy !== null}
        className={cn(ledgerCard, "overflow-hidden")}
      >
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-3.5">
          <p className={cn(noteText, "min-w-0 flex-1 basis-[260px]")}>
            Compares the newest iso-codes release with the dictionary. Nothing
            changes until you apply.
          </p>
          <Button
            ref={checkButton}
            type="button"
            variant="outline"
            className="ml-auto"
            disabled={busy !== null}
            onClick={() => void check()}
          >
            {busy === "checking" ? <Spinner /> : null}
            {busy === "checking" ? "Checking…" : "Check for updates"}
          </Button>
        </div>
        {preview ? (
          <div className="ledger-fade border-t border-border/60">
            <div className="px-4 pb-2.5 pt-3">
              <h2
                ref={previewHeading}
                tabIndex={-1}
                className="font-mono text-[12.5px] font-medium tabular-nums outline-none"
              >
                <Words className="block">iso-codes {preview.version}</Words>
              </h2>
              <p className={noteText}>{previewSummary(preview)}</p>
            </div>
            {/* The list scrolls on its own, so a long release never pushes the
                actions off the page; it takes focus so a keyboard can scroll. */}
            <Name id={listNameId}>
              {`Changes in iso-codes ${preview.version}`}
            </Name>
            <div
              role="region"
              aria-labelledby={listNameId}
              tabIndex={0}
              className={cn(
                "max-h-[24rem] overflow-y-auto border-t border-border/60 pb-1.5 font-mono text-[12px] leading-[1.75] tabular-nums",
                // The card clips everything outside it, so the list's focus
                // indicator is drawn inside its own box: the same solid accent
                // ring and soft halo, all of it visible.
                "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring focus-visible:ring-[6px] focus-visible:ring-inset focus-visible:ring-accent-soft",
              )}
            >
              <ul>
                <Group
                  label="Countries or regions added"
                  size={preview.countriesAdded.length}
                >
                  {preview.countriesAdded.map((entry) => (
                    <Added key={entry.code} {...entry} />
                  ))}
                </Group>
                <Group
                  label="Countries or regions renamed"
                  size={preview.countriesRenamed.length}
                >
                  {preview.countriesRenamed.map((entry) => (
                    <Renamed key={entry.code} {...entry} />
                  ))}
                </Group>
                <Group
                  label="Subdivisions added"
                  size={preview.subdivisionsAdded.length}
                >
                  {preview.subdivisionsAdded.map((entry) => (
                    <Added key={entry.code} {...entry} />
                  ))}
                </Group>
                <Group
                  label="Countries or regions retired"
                  size={preview.countriesRetired.length}
                >
                  {preview.countriesRetired.map((entry) => (
                    <Retired key={entry.code} {...entry} />
                  ))}
                </Group>
                <Group
                  label="Countries or regions restored"
                  size={preview.countriesRestored.length}
                >
                  {preview.countriesRestored.map((entry) => (
                    <Added key={entry.code} {...entry} />
                  ))}
                </Group>
                <Group
                  label="Subdivisions retired"
                  size={preview.subdivisionsRetired.length}
                >
                  {preview.subdivisionsRetired.map((entry) => (
                    <Retired key={entry.code} {...entry} />
                  ))}
                </Group>
                <Group
                  label="Subdivisions restored"
                  size={preview.subdivisionsRestored.length}
                >
                  {preview.subdivisionsRestored.map((entry) => (
                    <Restored key={entry.code} {...entry} />
                  ))}
                </Group>
              </ul>
            </div>
            <div className="border-t border-border/60 bg-muted px-4 py-3">
              {/* A release that retires a country or region, or more than 5%
                  of the subdivisions, waits for the operator: one line in
                  ink-secondary, and the box Apply waits for. */}
              {confirmNote ? (
                <div className="mb-3 space-y-2">
                  <p id={confirmNoteId} className={noteText}>
                    {confirmNote}
                  </p>
                  <div className="relative flex items-center gap-2">
                    <Checkbox
                      id={confirmId}
                      checked={confirmed}
                      onCheckedChange={(state) => setConfirmed(state === true)}
                      disabled={busy !== null}
                      aria-describedby={confirmNoteId}
                    />
                    <Label htmlFor={confirmId}>{dictionaryConfirmLabel}</Label>
                  </div>
                </div>
              ) : null}
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  ref={applyButton}
                  type="button"
                  disabled={
                    busy !== null || (preview.needsConfirmation && !confirmed)
                  }
                  onClick={() => void apply()}
                >
                  {busy === "applying" ? <Spinner /> : null}
                  {busy === "applying"
                    ? "Applying…"
                    : `Apply iso-codes ${preview.version}`}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={cancel}
                >
                  Cancel
                </Button>
              </div>
            </div>
          </div>
        ) : null}
      </div>
      {/* Stays in the accessibility tree while empty, so its first message is
          announced; a refresh keeps it, because this card stays mounted. */}
      <p
        role="status"
        aria-live="polite"
        className={cn(noteText, "mt-2 empty:sr-only")}
      >
        <Words>{message}</Words>
      </p>
    </div>
  );
}
