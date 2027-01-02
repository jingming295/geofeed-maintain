"use client";

import { useId, useRef, useState } from "react";
import { FileUp } from "lucide-react";
import { ledgerFocus, liveLine, noteText } from "@/components/app/page-header";
import { MarkedCode } from "@/components/catalog/location-fields";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { Cidr } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { Words } from "@/components/ui/words";
import { call } from "@/lib/client/api";
import { cn } from "@/lib/utils";
import {
  importMaxBytes,
  importMaxRows,
  importLineLimitMessage,
  importLimitMessage,
  importRowsMessage,
  importSizeMessage,
  type ImportChange,
  type ImportLocation,
  type ImportPreview,
  type ImportRow,
} from "@/modules/catalog/domain/geofeed-import";
import { locationTextMaxLength } from "@/modules/catalog/domain/location";
import {
  errorCode,
  genericMessage,
  statusMessage,
} from "@/modules/catalog/messages";

const reasons = {
  network:
    "Invalid IP address or network. Check the prefix length and host bits.",
  duplicate: "Duplicate network. All occurrences were skipped.",
  format: "Use five comma-separated fields, with no commas inside a field.",
  line_too_long: importLineLimitMessage,
  country: "Enter a valid two-letter country or region code.",
  subdivision:
    "Use a subdivision of this country or region, such as US-CA for California.",
  city: `City must have visible text and at most ${locationTextMaxLength} characters.`,
  zipcode: `Zipcode must have visible text and at most ${locationTextMaxLength} characters.`,
  empty: "Empty location skipped. The current location will stay.",
  retired:
    "This country or region or subdivision is retired. Use a current code.",
  unmatched: "No exact match in this AS.",
  unchanged: "Already up to date.",
};

const fields = [
  ["country", "Country or region"],
  ["subdivision", "Subdivision"],
  ["city", "City"],
  ["zipcode", "Zipcode"],
] as const;

function readablePlace(value: unknown): value is ImportLocation {
  if (!value || typeof value !== "object") return false;
  const place = value as Partial<ImportLocation>;
  return (
    typeof place.country === "string" &&
    /^[A-Z]{2}$/.test(place.country) &&
    (place.countryRetired === undefined ||
      typeof place.countryRetired === "boolean") &&
    (place.subdivisionRetired === undefined ||
      typeof place.subdivisionRetired === "boolean") &&
    fields.every(
      ([key]) => place[key] === null || typeof place[key] === "string",
    )
  );
}

function readablePreview(value: unknown): value is ImportPreview {
  if (!value || typeof value !== "object") return false;
  const { rows, previewId } = value as Partial<ImportPreview>;
  return (
    typeof previewId === "string" &&
    /^[a-f0-9]{64}$/.test(previewId) &&
    Array.isArray(rows) &&
    rows.length <= importMaxRows &&
    rows.every(
      (row, index) =>
        row &&
        typeof row === "object" &&
        Number.isSafeInteger(row.line) &&
        row.line > (index === 0 ? 0 : rows[index - 1].line) &&
        typeof row.cidr === "string" &&
        (row.ignored === undefined || typeof row.ignored === "string") &&
        ("issue" in row
          ? !("current" in row || "next" in row) &&
            typeof row.issue === "string" &&
            Object.hasOwn(reasons, row.issue)
          : (row.current === null || readablePlace(row.current)) &&
            readablePlace(row.next)),
    )
  );
}

function fieldValue(
  place: ImportLocation | null,
  key: (typeof fields)[number][0],
) {
  const value = place?.[key] ?? null;
  return key === "subdivision" && value ? `${place?.country}-${value}` : value;
}

function displayValue(value: string | null, retired: boolean) {
  if (value === "Empty" || (value?.startsWith("“") && value.endsWith("”")))
    return (
      <Words>
        <span className="sr-only">
          {value === "Empty" ? "Text " : "Quoted text "}
        </span>
        {`“${value}”`}
      </Words>
    );
  return <MarkedCode text={value ?? "Empty"} retired={retired} />;
}

function retired(place: ImportLocation | null, key: string) {
  return !!(
    (key === "country" && place?.countryRetired) ||
    (key === "subdivision" && place?.subdivisionRetired)
  );
}

// Each field keeps its label and its place on a narrow screen. Explicit
// empty values distinguish clearing a field from keeping the old value.
function Comparison({ current, next }: ImportChange) {
  return (
    <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-4">
      {fields.map(([key, label]) => {
        const old = fieldValue(current, key);
        const value = fieldValue(next, key);
        return (
          <div key={key} className="min-w-0">
            <dt className="text-[11.5px] text-muted-foreground">{label}</dt>
            <Words as="dd" className="wrap-anywhere text-[13px]">
              {current && old !== value ? (
                <span className="block text-muted-foreground">
                  <span className="sr-only">Current </span>
                  <s>{displayValue(old, retired(current, key))}</s>
                </span>
              ) : null}
              <span
                className={cn(
                  "block",
                  old !== value && "font-medium text-draft-ink",
                )}
              >
                <span className="sr-only">After import </span>
                {displayValue(value, retired(next, key))}
              </span>
            </Words>
          </div>
        );
      })}
    </dl>
  );
}

const pageSize = 50;
const reading = "Reading file…";
const noData = "No data lines found. Blank lines and comments are ignored.";
const uncertain =
  "Could not tell whether the import finished. Reload the page to check.";

function readBytes(file: File): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const timer = window.setTimeout(() => {
      reject(new DOMException("Read timed out", "TimeoutError"));
      reader.abort();
    }, 30_000);
    reader.onloadend = () => {
      window.clearTimeout(timer);
      if (reader.result instanceof ArrayBuffer) resolve(reader.result);
      else reject(reader.error);
    };
    try {
      reader.readAsArrayBuffer(file);
    } catch (error) {
      window.clearTimeout(timer);
      reject(error);
    }
  });
}

function ReviewLine({
  row,
  checked,
  disabled,
  toggle,
}: {
  row: ImportRow;
  checked: boolean;
  disabled: boolean;
  toggle: () => void;
}) {
  const id = useId();
  const warning =
    row.ignored === undefined ? null : (
      <Words as="p" className={cn(noteText, "mt-2 wrap-anywhere")}>
        Columns after the fifth are ignored.{" "}
        <code className="whitespace-pre-wrap">{row.ignored}</code>
      </Words>
    );
  const name = (
    <>
      <span className="text-[12px] text-muted-foreground">{`Line ${row.line}`}</span>
      <span className="min-w-0 font-mono text-[12px] wrap-anywhere">
        <Cidr value={row.cidr} />
      </span>
    </>
  );
  return (
    <li
      className={cn(
        "relative border-b px-3 py-3 last:border-0",
        checked && "bg-plus-wash",
      )}
    >
      {"issue" in row ? (
        <>
          <div className="flex flex-wrap items-center gap-x-2">{name}</div>
          <p className={noteText}>{reasons[row.issue]}</p>
          {warning}
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Checkbox
              id={id}
              checked={checked}
              aria-describedby={`${id}-change`}
              disabled={disabled}
              onCheckedChange={toggle}
            />
            <Label
              htmlFor={id}
              className="min-h-6 min-w-0 cursor-pointer flex-wrap leading-normal"
            >
              {name}
            </Label>
            {!row.current ? (
              <span className={noteText}>No location yet</span>
            ) : null}
          </div>
          <div id={`${id}-change`}>
            <Comparison {...row} />
            {warning}
          </div>
        </>
      )}
    </li>
  );
}

export function GeofeedImport({
  api,
  asNumber,
  disabled,
  onSaved,
}: {
  api: string;
  asNumber: number | undefined;
  disabled: boolean;
  onSaved: (networks: string[]) => Promise<void>;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const fileRequest = useRef(0);
  const textBox = useRef<HTMLTextAreaElement>(null);
  const summary = useRef<HTMLParagraphElement>(null);
  const fileId = useId();
  const textId = useId();
  const summaryId = useId();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [selected, setSelected] = useState(new Set<number>());
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const changes = preview?.rows.filter((row) => "next" in row) ?? [];
  const waiting = !!busy;

  function edit(message = "") {
    setPreview(null);
    setPage(0);
    setSelected(new Set());
    setMessage(message);
  }

  function close() {
    setOpen(false);
    fileRequest.current++;
    if (fileInput.current) fileInput.current.value = "";
    edit();
    setText("");
  }

  // A file populates the very same editable text the paste path uses.
  // Refuse invalid UTF-8 rather than saving replacement characters.
  async function read(file: File) {
    const request = ++fileRequest.current;
    setMessage("");
    function failed(reason: string) {
      if (request !== fileRequest.current) return;
      // Keep the last editable text. Clearing the failed selection also
      // allows the same file to fire another change after it is repaired.
      if (fileInput.current) fileInput.current.value = "";
      setMessage(reason);
      setBusy("");
    }
    if (file.size > importMaxBytes) {
      failed(importSizeMessage);
      return;
    }
    setBusy(reading);
    let data: ArrayBuffer;
    try {
      data = await readBytes(file);
    } catch (error) {
      failed(
        error instanceof DOMException && error.name === "TimeoutError"
          ? "Reading the file took more than 30 seconds. Choose it again."
          : "Could not read this file. Check the file and try again.",
      );
      return;
    }
    if (request !== fileRequest.current) return;
    try {
      const source = new TextDecoder("utf-8", { fatal: true }).decode(data);
      setText(source);
      if (!source.trim()) setMessage(noData);
      setBusy("");
    } catch {
      failed("Could not read this file as UTF-8. Choose a UTF-8 text file.");
    }
  }

  async function submit() {
    if (waiting || (preview && !selected.size)) return;
    if (new TextEncoder().encode(text).length > importMaxBytes) {
      setMessage(importSizeMessage);
      return;
    }
    setBusy(preview ? "Importing locations…" : "Checking networks…");
    setMessage("");
    try {
      const { status, result } = await call(`${api}/import`, {
        method: "POST",
        signal: AbortSignal.timeout(60_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          preview
            ? { text, previewId: preview.previewId, lines: [...selected] }
            : { text },
        ),
      });
      if (preview && status >= 500) {
        edit(uncertain);
        return;
      }
      if (status !== 200) {
        if (status === 409)
          edit(
            "This record or its locations changed. Nothing was imported. Preview again.",
          );
        else if (status === 413)
          edit(
            "The request exceeds 3 MiB after encoding. Remove comments or import in smaller batches.",
          );
        else if (
          result?.message === importSizeMessage ||
          result?.message === importRowsMessage
        )
          edit(result.message);
        else
          edit(
            statusMessage(
              status,
              errorCode(result?.code),
              "add",
              "Check the input and preview again.",
            ),
          );
        return;
      }
      if (result?.code !== 0) throw new Error();
      if (preview) {
        if (
          (result.data as { imported?: number } | undefined)?.imported !==
          selected.size
        )
          throw new Error();
        setBusy("Locations saved. Reloading the list…");
        await onSaved(
          changes
            .filter((row) => selected.has(row.line))
            .map((row) => row.cidr),
        );
        close();
      } else {
        const data = result.data;
        if (!readablePreview(data)) {
          edit("Could not read this preview. Preview again.");
          return;
        }
        if (!data.rows.length) setMessage(noData);
        else setPreview(data);
      }
    } catch {
      edit(preview ? uncertain : genericMessage);
    } finally {
      setBusy("");
    }
  }

  return (
    <>
      <Button
        ref={trigger}
        variant="outline"
        disabled={disabled}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <FileUp aria-hidden="true" />
        Import geofeed
      </Button>
      <Dialog
        open={open}
        dismissible={!waiting}
        onOpenChange={(value) => {
          if (!value) close();
        }}
      >
        <DialogContent
          finalFocus={() => trigger.current}
          className="flex max-h-[92dvh] flex-col overflow-y-auto p-4 sm:max-w-3xl sm:p-6"
        >
          <DialogHeader className="pr-5 text-left">
            <DialogTitle>{`Import geofeed${asNumber ? " for AS" + asNumber : ""}`}</DialogTitle>
            <DialogDescription className={noteText}>
              {preview
                ? "Select the changes to save. Crossed-out values will be replaced. Missing cities and zipcodes will be added to your list. Publishing is separate."
                : "Choose a UTF-8 file or paste the text below. Only exact matches in this AS can be updated. " +
                  importLimitMessage +
                  " " +
                  importLineLimitMessage}
            </DialogDescription>
          </DialogHeader>
          {preview ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p
                  ref={summary}
                  id={summaryId}
                  tabIndex={-1}
                  className="rounded-sm text-[13px] font-medium tabular-nums outline-ring"
                >
                  <Words>{`${changes.length} available · ${preview.rows.length - changes.length} skipped`}</Words>
                </p>
                {changes.length > 1 ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={waiting}
                    onClick={() =>
                      setSelected(
                        selected.size === changes.length
                          ? new Set()
                          : new Set(changes.map((row) => row.line)),
                      )
                    }
                  >
                    {selected.size === changes.length
                      ? "Deselect all"
                      : `Select all ${changes.length}`}
                  </Button>
                ) : null}
              </div>
              <ol
                key={page}
                tabIndex={0}
                aria-labelledby={summaryId}
                className={cn(
                  "min-h-28 overflow-y-auto rounded-lg border bg-card",
                  ledgerFocus,
                )}
              >
                {preview.rows
                  .slice(page * pageSize, (page + 1) * pageSize)
                  .map((row) => (
                    <ReviewLine
                      key={row.line}
                      row={row}
                      checked={selected.has(row.line)}
                      disabled={waiting}
                      toggle={() => {
                        const next = new Set(selected);
                        if (!next.delete(row.line)) next.add(row.line);
                        setSelected(next);
                      }}
                    />
                  ))}
              </ol>
              {preview.rows.length > pageSize ? (
                <div className="flex items-center justify-between gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={waiting || page === 0}
                    onClick={() => setPage(page - 1)}
                  >
                    Previous
                  </Button>
                  <Words
                    className={noteText}
                  >{`Page ${page + 1} of ${Math.ceil(preview.rows.length / pageSize)}`}</Words>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      waiting || (page + 1) * pageSize >= preview.rows.length
                    }
                    onClick={() => setPage(page + 1)}
                  >
                    Next
                  </Button>
                </div>
              ) : null}
            </>
          ) : (
            <div className="min-w-0 space-y-3">
              <Label htmlFor={fileId}>Geofeed file</Label>
              <Input
                ref={fileInput}
                id={fileId}
                type="file"
                className="cursor-pointer p-0 file:mr-3 file:h-full file:cursor-pointer file:border-r file:border-border file:bg-hover-wash file:px-3"
                disabled={waiting && busy !== reading}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file && (!waiting || busy === reading)) void read(file);
                }}
              />
              <Label htmlFor={textId}>Geofeed text</Label>
              <Textarea
                ref={textBox}
                id={textId}
                rows={7}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                placeholder="192.0.2.0/24,US,US-CA,Oakland,94607"
                value={text}
                readOnly={waiting}
                onChange={(event) => {
                  if (fileInput.current) fileInput.current.value = "";
                  const value = event.target.value;
                  setText(value);
                  setMessage(value && !value.trim() ? noData : "");
                }}
                className="block max-h-[35dvh] text-[12px] leading-relaxed"
              />
            </div>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <p role="status" className={cn(liveLine, "mr-auto")}>
              <Words>
                {busy ||
                  message ||
                  (preview ? `${selected.size} selected` : "")}
              </Words>
            </p>
            <Button variant="ghost" disabled={waiting} onClick={close}>
              Cancel
            </Button>
            {preview ? (
              <Button
                variant="outline"
                disabled={waiting}
                onClick={() => edit()}
                heir={() => [textBox.current]}
              >
                Edit input
              </Button>
            ) : null}
            <Button
              disabled={waiting || (preview ? !selected.size : !text.trim())}
              task={!!preview}
              heir={() => [summary.current, textBox.current]}
              onClick={() => void submit()}
            >
              {waiting ? <Spinner /> : null}
              {preview ? "Import selected" : "Preview"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
