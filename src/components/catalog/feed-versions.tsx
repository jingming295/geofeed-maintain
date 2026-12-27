"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { liveLine, loadingLine, noteText } from "@/components/app/page-header";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cellWords, Words } from "@/components/ui/words";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { genericMessage, statusMessage } from "@/modules/catalog/messages";
import { call, type ApiResult } from "@/components/catalog/location-fields";

export type FeedVersionView = {
  id: string;
  version: number;
  createdAt: string;
  lineCount: number;
  current: boolean;
};

// What a successful load reports: what it listed, not what a click did. The
// restore result has its own line so opening the page never announces one.
function listingMessage(count: number): string {
  if (count === 0) return "No version is published yet.";
  return "";
}

// A 404 is the one answer for an unknown version, another record's version, a
// version outside the retained set and a deleted or blocked record, so the copy
// cannot be more specific than this. Every other status comes from the shared
// `statusMessage`, which is also what keeps a `forbidden` (a session that has not
// completed step-up) from being reported as "sign in again": signing in cannot
// fix it.
function failureMessage(
  status: number,
  result: ApiResult | null,
  context: "list" | "restore",
): string {
  if (status === 404) return "This version is not available for your account.";
  return statusMessage(
    status,
    (result?.code as string | undefined) ?? undefined,
    context === "restore" ? "add" : "list",
    "That request could not be processed. Reload the page and try again.",
  );
}

// The serving version's mark: a success dot and its words.
function ServingNow({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs", className)}>
      <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
      Serving now
    </span>
  );
}

// A timestamp that may wrap only between its date and its time: a narrow
// Created column shows the time under the date, never a date split at a hyphen.
function Stamp({ text }: { text: string }) {
  const [day, ...time] = text.split(" ");
  return (
    <Words className={cellWords}>
      <span className="whitespace-nowrap">{day}</span>
      {time.length > 0 ? (
        <>
          {" "}
          <span className="whitespace-nowrap">{time.join(" ")}</span>
        </>
      ) : null}
    </Words>
  );
}

// Server timestamps are shown in UTC, the zone every stored instant is in.
function utc(createdAt: string): string {
  const at = new Date(createdAt);
  if (!Number.isFinite(at.getTime())) return createdAt;
  return `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

// A page is only usable when every row has the fields the table renders; a
// partial payload is treated as a failed load rather than shown half-empty.
function pageOf(status: number, result: ApiResult | null) {
  if (status !== 200 || result?.code !== 0) return null;
  const rows = (result.data as { versions?: unknown } | undefined)?.versions;
  if (!Array.isArray(rows)) return null;
  const versions: FeedVersionView[] = [];
  for (const row of rows as Array<Partial<FeedVersionView>>) {
    if (
      !row ||
      typeof row.id !== "string" ||
      typeof row.version !== "number" ||
      typeof row.createdAt !== "string" ||
      typeof row.lineCount !== "number" ||
      typeof row.current !== "boolean"
    )
      return null;
    versions.push({
      id: row.id,
      version: row.version,
      createdAt: row.createdAt,
      lineCount: row.lineCount,
      current: row.current,
    });
  }
  return versions;
}

export function FeedVersions({ asnId }: { asnId: string }) {
  const router = useRouter();
  const restoring = useRef(false);
  const [versions, setVersions] = useState<FeedVersionView[] | null>(null);
  const [message, setMessage] = useState("Loading published versions…");
  // Restore results live in their own line: a load must never be able to
  // overwrite or imitate one, and a load reports what it listed.
  const [restoreMessage, setRestoreMessage] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const api = `/api/manage/asns/${asnId}/feed-versions`;

  // The page of versions, or `null` when the response is not a usable page. The
  // record's URL is the only input, so it is fetched once per mount.
  const fetchPage = useCallback(async () => {
    const { status, result } = await call(api);
    return { status, result, page: pageOf(status, result) };
  }, [api]);

  const applyPage = useCallback((page: FeedVersionView[]) => {
    setVersions(page);
    setMessage(listingMessage(page.length));
  }, []);

  useEffect(() => {
    let active = true;
    void fetchPage()
      .then(({ status, result, page }) => {
        if (!active) return;
        if (!page) {
          setVersions([]);
          setMessage(
            status === 200
              ? genericMessage
              : failureMessage(status, result, "list"),
          );
          return;
        }
        applyPage(page);
      })
      .catch(() => {
        if (!active) return;
        setVersions([]);
        setMessage(genericMessage);
      });
    return () => {
      active = false;
    };
  }, [fetchPage, applyPage]);

  async function restore(version: FeedVersionView) {
    // One restore at a time: two clicks would each move the pointer and the copy
    // would describe whichever answered last.
    if (restoring.current) return;
    restoring.current = true;
    setBusyId(version.id);
    setRestoreMessage(`Restoring version ${version.version}…`);
    try {
      const { status, result } = await call(`${api}/${version.id}/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // The version is named by the path; the body is deliberately empty.
        body: "{}",
      });
      if (status === 200 && result?.code === 0) {
        const restored = (
          result.data as { version?: { version?: unknown } } | undefined
        )?.version?.version;
        const number =
          typeof restored === "number" ? restored : version.version;
        const refreshed = await fetchPage();
        if (refreshed.page) applyPage(refreshed.page);
        // The sentence above reads the server's pointer.
        router.refresh();
        setRestoreMessage(
          refreshed.page
            ? `Version ${number} restored. The public link now serves these bytes; your prefixes and annotations are unchanged.`
            : `Version ${number} may have been restored, but the list could not be refreshed. Reload to check.`,
        );
        return;
      }
      setRestoreMessage(failureMessage(status, result, "restore"));
    } catch {
      setRestoreMessage(genericMessage);
    } finally {
      restoring.current = false;
      setBusyId(null);
    }
  }

  return (
    <div className="mt-6">
      <p role="status" aria-live="polite" className={liveLine}>
        <Words>{message}</Words>
      </p>

      {versions === null ? (
        <p className={loadingLine}>
          <Spinner /> Loading…
        </p>
      ) : versions.length === 0 ? null : (
        // Fixed columns (DESIGN.md · Data table), each with room for v10000,
        // 200,000 lines (the feed's limit) and a wider system font; the
        // actions column fits "Restoring…" with its spinner, so a restore
        // never moves a column. Five columns do not fit a table narrower than
        // 34rem (a phone): there the line count stands under the version, the
        // status rides in the actions cell, which the serving version leaves
        // empty, and Created takes the rest, its time under its date.
        <Table className="ledger-settle table-fixed">
          <TableHeader>
            <TableRow>
              <TableHead className="w-[7rem] @min-[34rem]:w-[4.5rem]">
                Version
              </TableHead>
              <TableHead className="@min-[34rem]:w-[10.25rem]">
                Created
              </TableHead>
              <TableHead className="hidden w-[4.5rem] text-right @min-[34rem]:table-cell">
                Lines
              </TableHead>
              <TableHead className="hidden @min-[34rem]:table-cell">
                <span className="sr-only">Status</span>
              </TableHead>
              <TableHead className="w-[8.25rem] text-right">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {versions.map((version) => (
              <TableRow key={version.id} className="h-11">
                <TableCell className="font-mono text-[13px] font-semibold">
                  <Words className={cellWords}>v{version.version}</Words>
                  {/* In a narrow table the line count stands under the
                      version, the Lines column hidden. */}
                  <Words className="block font-sans text-xs font-normal text-muted-foreground @min-[34rem]:hidden">
                    <span className="font-mono">
                      {version.lineCount.toLocaleString("en-US")}
                    </span>{" "}
                    {version.lineCount === 1 ? "line" : "lines"}
                  </Words>
                </TableCell>
                <TableCell className="whitespace-normal font-mono text-xs text-muted-foreground">
                  <Stamp text={utc(version.createdAt)} />
                </TableCell>
                <TableCell className="hidden text-right font-mono text-xs @min-[34rem]:table-cell">
                  {version.lineCount.toLocaleString("en-US")}
                </TableCell>
                <TableCell className="hidden @min-[34rem]:table-cell">
                  {version.current ? (
                    <ServingNow />
                  ) : (
                    <span className="sr-only">Older</span>
                  )}
                </TableCell>
                <TableCell className="text-right">
                  {/* The serving version has nothing to restore; in a narrow
                      table its status stands here instead. */}
                  {version.current ? (
                    <ServingNow className="@min-[34rem]:hidden" />
                  ) : (
                    <>
                      {/* The status cell is hidden in a narrow table; its
                          words for a screen reader move here with it. */}
                      <span className="sr-only @min-[34rem]:hidden">Older</span>
                      <Button
                        size="sm"
                        variant="outline"
                        type="button"
                        disabled={busyId !== null}
                        // The version that serves now has no button: the focus
                        // goes to this page's tab above the list.
                        heir={() => [
                          document.querySelector<HTMLElement>(
                            '#tab-versions[aria-current="page"]',
                          ),
                        ]}
                        onClick={() => void restore(version)}
                      >
                        {busyId === version.id ? <Spinner /> : null}
                        {busyId === version.id ? "Restoring…" : "Restore"}
                      </Button>
                    </>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      {restoreMessage ? (
        <p role="status" aria-live="polite" className={cn(noteText, "mt-4")}>
          <Words>{restoreMessage}</Words>
        </p>
      ) : null}
    </div>
  );
}
