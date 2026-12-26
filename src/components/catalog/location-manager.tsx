"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  PageHeader,
  floatLine,
  ledgerCard,
  liveLine,
  loadingLine,
  sectionLabel,
} from "@/components/app/page-header";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
import { locationTextMaxLength } from "@/modules/catalog/domain/location";
import type { LocationUsage } from "@/infra/db/locations";
import {
  errorCode,
  genericMessage,
  locationIsUsed,
  locationUseNotice,
  locationAddFailureMessage,
  locationInvalidMessage,
  statusMessage,
} from "@/modules/catalog/messages";
import {
  LocationFields,
  MarkedCode,
  call,
  listed,
  type ApiCall,
  type CityView,
  type CountryView,
  type ZipcodeView,
} from "@/components/catalog/location-fields";

function listMessage({ status, result }: ApiCall): string {
  return statusMessage(
    status,
    errorCode(result?.code),
    "list",
    locationInvalidMessage,
  );
}

const noCities = "No cities yet. Add the first one above.";
const noZipcodes = "No zipcodes yet. Add the first one above.";

type DeleteTarget = { kind: "city" | "zipcode"; id: string; label: string };

// What the page's server already read; `null` when that read failed and the
// lists are left to fetch here, with their own loading and failure states.
export type LocationPageData = {
  countries: CountryView[];
  cities: CityView[];
  zipcodes: ZipcodeView[];
  usage: LocationUsage;
};

// The country or region column of the city and zipcode tables: 7.25rem holds
// its header on one line with room for a wider system font; in a table
// narrower than 24rem it gives the city 1.75rem, the header taking two tight
// lines inside the same 32px row.
const countryHead =
  "w-[5.5rem] whitespace-normal leading-tight @min-[24rem]:w-[7.25rem] @min-[24rem]:whitespace-nowrap";

export function LocationManager({
  initial,
}: {
  initial: LocationPageData | null;
}) {
  const router = useRouter();
  const citySubmitting = useRef(false);
  const zipcodeSubmitting = useRef(false);
  // Set once this surface has written or reloaded; the initial list fetch
  // predates it and must not overwrite newer rows or messages when it lands.
  const mutatedCities = useRef(false);
  const mutatedZipcodes = useRef(false);

  const [countries, setCountries] = useState<CountryView[] | null>(
    initial?.countries ?? null,
  );
  const [cityList, setCityList] = useState<CityView[] | null>(
    initial?.cities ?? null,
  );
  const [zipcodeList, setZipcodeList] = useState<ZipcodeView[] | null>(
    initial?.zipcodes ?? null,
  );
  const [countryMessage, setCountryMessage] = useState(
    initial ? "" : "Loading countries or regions…",
  );
  const [cityMessage, setCityMessage] = useState(
    initial
      ? initial.cities.length === 0
        ? noCities
        : ""
      : "Loading your cities…",
  );
  const [zipcodeMessage, setZipcodeMessage] = useState(
    initial
      ? initial.zipcodes.length === 0
        ? noZipcodes
        : ""
      : "Loading your zipcodes…",
  );

  const [cityCountry, setCityCountry] = useState("");
  const [citySubdivision, setCitySubdivision] = useState("");
  const [cityName, setCityName] = useState("");
  const [cityBusy, setCityBusy] = useState(false);

  const [zipCountry, setZipCountry] = useState("");
  const [zipSubdivision, setZipSubdivision] = useState("");
  const [zipCity, setZipCity] = useState("");
  const [zipCode, setZipCode] = useState("");
  const [zipBusy, setZipBusy] = useState(false);

  // The target outlives `deleteOpen` so the title stays put while the dialog
  // animates out.
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteMessage, setDeleteMessage] = useState("");
  const deleting = useRef(false);
  // Where focus returns when the dialog closes: it has no trigger of its own, so
  // without this a keyboard user would land back on the page body.
  const deleteFocus = useRef<HTMLElement | null>(null);

  const loaded = initial !== null;
  useEffect(() => {
    if (loaded) return;
    let active = true;
    void Promise.all([
      call("/api/locations/countries"),
      call("/api/manage/cities"),
      call("/api/manage/zipcodes"),
    ])
      .then(([countryResponse, cityResponse, zipcodeResponse]) => {
        if (!active) return;
        const countryRows = listed<CountryView>(countryResponse, "countries");
        setCountries(countryRows);
        setCountryMessage(
          countryRows === null
            ? listMessage(countryResponse)
            : countryRows.length === 0
              ? "The public dictionaries are empty. Ask the operator to run `npm run locations:seed`."
              : "",
        );
        if (!mutatedCities.current) {
          const cityRows = listed<CityView>(cityResponse, "cities");
          setCityList(cityRows);
          setCityMessage(
            cityRows
              ? cityRows.length === 0
                ? noCities
                : ""
              : listMessage(cityResponse),
          );
        }
        if (!mutatedZipcodes.current) {
          const zipcodeRows = listed<ZipcodeView>(zipcodeResponse, "zipcodes");
          setZipcodeList(zipcodeRows);
          setZipcodeMessage(
            zipcodeRows
              ? zipcodeRows.length === 0
                ? noZipcodes
                : ""
              : listMessage(zipcodeResponse),
          );
        }
      })
      .catch(() => {
        if (!active) return;
        setCountries(null);
        setCityList(null);
        setZipcodeList(null);
        setCountryMessage(genericMessage);
        setCityMessage(genericMessage);
        setZipcodeMessage(genericMessage);
      });
    return () => {
      active = false;
    };
  }, [loaded]);

  const refreshCities = useCallback(async () => {
    mutatedCities.current = true;
    try {
      const response = await call("/api/manage/cities");
      const rows = listed<CityView>(response, "cities");
      if (rows) setCityList(rows);
      else setCityMessage(listMessage(response));
      // What the server would hand this page next time has just gone stale.
      router.refresh();
    } catch {
      setCityMessage(genericMessage);
    }
  }, [router]);

  const refreshZipcodes = useCallback(async () => {
    mutatedZipcodes.current = true;
    try {
      const response = await call("/api/manage/zipcodes");
      const rows = listed<ZipcodeView>(response, "zipcodes");
      if (rows) setZipcodeList(rows);
      else setZipcodeMessage(listMessage(response));
      // What the server would hand this page next time has just gone stale.
      router.refresh();
    } catch {
      setZipcodeMessage(genericMessage);
    }
  }, [router]);

  async function addCity(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (citySubmitting.current) return;
    const name = cityName.trim();
    // Client-side feedback only; the API validates the same rules independently.
    if (!cityCountry || !name) {
      setCityMessage("Choose a country or region and enter a city name.");
      return;
    }
    citySubmitting.current = true;
    setCityBusy(true);
    setCityMessage("Adding the city…");
    try {
      const body: Record<string, string> = { name, countryCode: cityCountry };
      if (citySubdivision) body.subdivisionCode = citySubdivision;
      const { status, result } = await call("/api/manage/cities", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (status === 201 && result?.code === 0) {
        const added = (result.data as { city?: CityView } | undefined)?.city;
        setCityName("");
        setCityMessage(
          added && typeof added.name === "string"
            ? `${added.name} added.`
            : "The city may have been saved, but the response was incomplete. Reload to check.",
        );
        await refreshCities();
        return;
      }
      // A retired code (epic 10, story 3) and a city already in the list are
      // each refused with their own sentence.
      setCityMessage(locationAddFailureMessage(status, result));
    } catch {
      setCityMessage(genericMessage);
    } finally {
      citySubmitting.current = false;
      setCityBusy(false);
    }
  }

  async function addZipcode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (zipcodeSubmitting.current) return;
    const code = zipCode.trim();
    if (!zipCountry || !code) {
      setZipcodeMessage("Choose a country or region and enter a zipcode.");
      return;
    }
    zipcodeSubmitting.current = true;
    setZipBusy(true);
    setZipcodeMessage("Adding the zipcode…");
    try {
      const body: Record<string, string> = { code, countryCode: zipCountry };
      if (zipSubdivision) body.subdivisionCode = zipSubdivision;
      if (zipCity) body.cityId = zipCity;
      const { status, result } = await call("/api/manage/zipcodes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (status === 201 && result?.code === 0) {
        const added = (result.data as { zipcode?: ZipcodeView } | undefined)
          ?.zipcode;
        setZipCode("");
        setZipcodeMessage(
          added && typeof added.code === "string"
            ? `${added.code} added.`
            : "The zipcode may have been saved, but the response was incomplete. Reload to check.",
        );
        await refreshZipcodes();
        return;
      }
      setZipcodeMessage(locationAddFailureMessage(status, result));
    } catch {
      setZipcodeMessage(genericMessage);
    } finally {
      zipcodeSubmitting.current = false;
      setZipBusy(false);
    }
  }

  // Known before the dialog opens, so it can say so at once. The server counts
  // again under its lock and stays the authority. Prefix counts come from the
  // page's server read (no prefix changes on this page); zipcodes are the list.
  // Without that read, nothing is known and a refused delete says why instead.
  const targetUses =
    deleteTarget && initial
      ? deleteTarget.kind === "city"
        ? {
            prefixes: initial.usage.cities[deleteTarget.id]?.prefixes ?? 0,
            unreachable:
              initial.usage.cities[deleteTarget.id]?.unreachable ?? 0,
            zipcodes: (zipcodeList ?? []).filter(
              (row) => row.cityId === deleteTarget.id,
            ).length,
          }
        : {
            prefixes: initial.usage.zipcodes[deleteTarget.id]?.prefixes ?? 0,
            unreachable:
              initial.usage.zipcodes[deleteTarget.id]?.unreachable ?? 0,
            zipcodes: 0,
          }
      : null;
  const targetInUse = targetUses !== null && locationIsUsed(targetUses);

  function openDelete(target: DeleteTarget, opener: HTMLElement) {
    deleteFocus.current = opener;
    setDeleteTarget(target);
    setDeleteMessage("");
    setDeleteOpen(true);
  }

  // The row is removed locally on success so the list, the title and the pickers
  // are right without a reload. A failure keeps the row and shows the server's
  // own sentence: only the server knows how many rows still use the entry.
  async function remove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = deleteTarget;
    if (!target || targetInUse || deleting.current) return;
    deleting.current = true;
    setDeleteBusy(true);
    setDeleteMessage("Deleting…");
    try {
      const path = target.kind === "city" ? "cities" : "zipcodes";
      const { status, result } = await call(
        `/api/manage/${path}/${target.id}/delete`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );
      if (status === 200 && result?.code === 0) {
        if (target.kind === "city") {
          mutatedCities.current = true;
          setCityList((rows) =>
            (rows ?? []).filter((row) => row.id !== target.id),
          );
          // The empty list's own guidance has to survive its last row going.
          setCityMessage(
            `${target.label} deleted.${cityList?.length === 1 ? ` ${noCities}` : ""}`,
          );
          // The zipcode form may still hold this city as its selection.
          setZipCity((current) => (current === target.id ? "" : current));
        } else {
          mutatedZipcodes.current = true;
          setZipcodeList((rows) =>
            (rows ?? []).filter((row) => row.id !== target.id),
          );
          setZipcodeMessage(
            `${target.label} deleted.${zipcodeList?.length === 1 ? ` ${noZipcodes}` : ""}`,
          );
        }
        // The button that opened the dialog is about to go with its row.
        const row = deleteFocus.current?.closest("tr");
        const neighbour =
          row?.nextElementSibling ?? row?.previousElementSibling;
        deleteFocus.current = neighbour?.querySelector("button") ?? null;
        setDeleteOpen(false);
        setDeleteMessage("");
        // What the server would hand this page next time has just gone stale.
        router.refresh();
        return;
      }
      setDeleteMessage(
        status === 401 || status === 403
          ? statusMessage(status, errorCode(result?.code), "list", "")
          : typeof result?.message === "string" && result.message.trim()
            ? result.message
            : genericMessage,
      );
    } catch {
      setDeleteMessage(genericMessage);
    } finally {
      deleting.current = false;
      setDeleteBusy(false);
    }
  }

  const countryOf = (code: string) =>
    countries?.find((country) => country.code === code);
  // A retired code keeps its row and is marked where it shows (epic 10, story
  // 3): the country's state comes from the public list, the subdivision's
  // with the row. Alone in its cell each is a box of its own (`cellWords`).
  const countryCell = (code: string, className?: string) => {
    const country = countryOf(code);
    return (
      <MarkedCode
        text={country?.name ?? code}
        retired={Boolean(country?.retired)}
        className={className}
      />
    );
  };
  const subdivisionCell = (
    row: { subdivisionCode: string | null; subdivisionRetired: boolean },
    className?: string,
  ) =>
    row.subdivisionCode ? (
      <MarkedCode
        text={row.subdivisionCode}
        retired={Boolean(row.subdivisionRetired)}
        className={className}
      />
    ) : (
      "—"
    );

  const counted = (count: number) =>
    count === 1 ? "1 zipcode" : `${count.toLocaleString("en-US")} zipcodes`;

  return (
    <section>
      <PageHeader
        title={
          cityList && zipcodeList
            ? `${cityList.length === 1 ? "1 city" : `${cityList.length.toLocaleString("en-US")} cities`} and ${counted(zipcodeList.length)}.`
            : "Cities and zipcodes"
        }
        note="Countries or regions and their subdivisions are shared. The cities and zipcodes you add stay private to your account."
      />
      <p role="status" aria-live="polite" className={cn(floatLine, "mt-1.5")}>
        <Words>{countryMessage}</Words>
      </p>

      <div className="mt-8 grid items-start gap-x-10 gap-y-12 lg:grid-cols-2">
        <section className="relative min-w-0">
          <h2 className={sectionLabel}>Cities</h2>
          <form
            onSubmit={addCity}
            className={cn(ledgerCard, "mt-3 space-y-3 p-4")}
          >
            <LocationFields
              id="city"
              countries={countries}
              cities={cityList}
              value={{
                countryCode: cityCountry,
                subdivisionCode: citySubdivision,
                cityId: "",
                zipcodeId: "",
              }}
              onChange={(next) => {
                setCityCountry(next.countryCode);
                setCitySubdivision(next.subdivisionCode);
              }}
              disabled={cityBusy}
              countryRequired
              withCity={false}
            />
            <div className="space-y-1.5">
              <Label htmlFor="city-name">City name</Label>
              <div className="flex gap-2">
                <Input
                  id="city-name"
                  name="cityName"
                  autoComplete="off"
                  placeholder="Springfield"
                  value={cityName}
                  maxLength={locationTextMaxLength}
                  disabled={cityBusy}
                  onChange={(event) => setCityName(event.target.value)}
                />
                <Button disabled={cityBusy || countries === null} type="submit">
                  {cityBusy ? <Spinner /> : null}
                  {cityBusy ? "Adding…" : "Add city"}
                </Button>
              </div>
            </div>
          </form>
          <p
            role="status"
            aria-live="polite"
            className={cn(floatLine, "inset-x-0 mt-1.5")}
          >
            <Words>{cityMessage}</Words>
          </p>
          {cityList === null ? (
            <p className={cn(loadingLine, "mt-10")}>
              <Spinner /> Loading…
            </p>
          ) : cityList.length === 0 ? null : (
            <div className="ledger-settle mt-10">
              {/* Fixed columns (DESIGN.md · Data table); the city takes the
                  rest and wraps. In a table narrower than 24rem (a phone, or
                  a half-width column beside the open sidebar) the country or
                  region column narrows, its header on two lines, so a city
                  name has room. */}
              <Table className="table-fixed">
                <TableHeader>
                  <TableRow>
                    <TableHead>City</TableHead>
                    <TableHead className={countryHead}>
                      Country or region
                    </TableHead>
                    <TableHead className="w-[5.25rem]">Subdivision</TableHead>
                    <TableHead className="w-[5rem]">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {cityList.map((city) => (
                    <TableRow key={city.id}>
                      <TableCell className="whitespace-normal break-words font-medium">
                        {city.name}
                      </TableCell>
                      <TableCell className="whitespace-normal break-words text-muted-foreground">
                        {countryCell(city.countryCode, cellWords)}
                      </TableCell>
                      <TableCell className="whitespace-normal font-mono text-xs text-muted-foreground">
                        {subdivisionCell(city, cellWords)}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Delete city ${city.name}`}
                          disabled={cityBusy}
                          onClick={(event) =>
                            openDelete(
                              { kind: "city", id: city.id, label: city.name },
                              event.currentTarget,
                            )
                          }
                        >
                          Delete
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </section>

        <section className="relative min-w-0">
          <h2 className={sectionLabel}>Zipcodes</h2>
          <form
            onSubmit={addZipcode}
            className={cn(ledgerCard, "mt-3 space-y-3 p-4")}
          >
            <LocationFields
              id="zip"
              countries={countries}
              cities={cityList}
              value={{
                countryCode: zipCountry,
                subdivisionCode: zipSubdivision,
                cityId: zipCity,
                zipcodeId: "",
              }}
              onChange={(next) => {
                setZipCountry(next.countryCode);
                setZipSubdivision(next.subdivisionCode);
                setZipCity(next.cityId);
              }}
              disabled={zipBusy}
              countryRequired
            />
            <div className="space-y-1.5">
              <Label htmlFor="zip-code">Zipcode</Label>
              <div className="flex gap-2">
                <Input
                  id="zip-code"
                  name="zipCode"
                  autoComplete="off"
                  placeholder="90210"
                  className="font-mono text-[12.5px]"
                  value={zipCode}
                  maxLength={locationTextMaxLength}
                  disabled={zipBusy}
                  onChange={(event) => setZipCode(event.target.value)}
                />
                <Button disabled={zipBusy || countries === null} type="submit">
                  {zipBusy ? <Spinner /> : null}
                  {zipBusy ? "Adding…" : "Add zipcode"}
                </Button>
              </div>
            </div>
          </form>
          <p
            role="status"
            aria-live="polite"
            className={cn(floatLine, "inset-x-0 mt-1.5")}
          >
            <Words>{zipcodeMessage}</Words>
          </p>
          {zipcodeList === null ? (
            <p className={cn(loadingLine, "mt-10")}>
              <Spinner /> Loading…
            </p>
          ) : zipcodeList.length === 0 ? null : (
            <div className="ledger-settle mt-10">
              {/* Fixed columns (DESIGN.md · Data table); the city takes the
                  rest and wraps. Five columns do not fit a table narrower
                  than 27rem (a phone, or a half-width column beside the open
                  sidebar): there the subdivision follows the country or
                  region in its cell, as a prefix's location reads; below
                  24rem the country or region column narrows as the city
                  table's does. */}
              <Table className="table-fixed">
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-[5rem]">Zipcode</TableHead>
                    <TableHead className={countryHead}>
                      Country or region
                    </TableHead>
                    <TableHead className="hidden w-[5.25rem] @min-[27rem]:table-cell">
                      Subdivision
                    </TableHead>
                    <TableHead>City</TableHead>
                    <TableHead className="w-[5rem]">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {zipcodeList.map((zipcode) => (
                    <TableRow key={zipcode.id}>
                      <TableCell className="whitespace-normal break-words font-mono text-xs font-medium">
                        {zipcode.code}
                      </TableCell>
                      <TableCell className="whitespace-normal break-words text-muted-foreground">
                        <Words className={cellWords}>
                          {countryCell(zipcode.countryCode)}
                          {zipcode.subdivisionCode ? (
                            <span className="@min-[27rem]:hidden">
                              {" · "}
                              <span className="font-mono text-xs">
                                {subdivisionCell(zipcode)}
                              </span>
                            </span>
                          ) : null}
                        </Words>
                      </TableCell>
                      <TableCell className="hidden whitespace-normal font-mono text-xs text-muted-foreground @min-[27rem]:table-cell">
                        {subdivisionCell(zipcode, cellWords)}
                      </TableCell>
                      <TableCell className="whitespace-normal break-words text-muted-foreground">
                        {cityList?.find((city) => city.id === zipcode.cityId)
                          ?.name ?? "—"}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Delete zipcode ${zipcode.code}`}
                          disabled={zipBusy}
                          onClick={(event) =>
                            openDelete(
                              {
                                kind: "zipcode",
                                id: zipcode.id,
                                label: zipcode.code,
                              },
                              event.currentTarget,
                            )
                          }
                        >
                          Delete
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </section>
      </div>

      <Dialog
        open={deleteOpen}
        dismissible={!deleteBusy}
        onOpenChange={(open, details) => {
          if (deleteBusy && !open) {
            details.cancel();
            return;
          }
          if (!open) {
            setDeleteOpen(false);
            setDeleteMessage("");
          }
        }}
      >
        <DialogContent
          // Last row gone: the add form's field is the nearest thing left.
          finalFocus={() =>
            deleteFocus.current ??
            document.getElementById(
              deleteTarget?.kind === "zipcode" ? "zip-code" : "city-name",
            )
          }
        >
          <DialogHeader>
            <DialogTitle>
              {targetInUse
                ? `${deleteTarget?.label ?? ""} is still in use`
                : `Delete ${deleteTarget?.kind ?? ""} ${deleteTarget?.label ?? ""}`}
            </DialogTitle>
            <DialogDescription>
              {targetInUse && deleteTarget && targetUses
                ? `${locationUseNotice(deleteTarget.kind, targetUses)}, then it can be deleted.`
                : `This ${deleteTarget?.kind ?? "entry"} is removed from your list and from every location picker, and this cannot be undone. Anything already published stays exactly as it is.`}
            </DialogDescription>
          </DialogHeader>
          <form className="space-y-3" onSubmit={(event) => void remove(event)}>
            <DialogFooter>
              <Button
                type="submit"
                variant={targetInUse ? "secondary" : "destructive"}
                disabled={deleteBusy || targetInUse}
              >
                {deleteBusy ? <Spinner /> : null}
                {deleteBusy
                  ? "Deleting…"
                  : `Delete ${deleteTarget?.kind ?? ""}`}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={deleteBusy}
                onClick={() => {
                  setDeleteOpen(false);
                  setDeleteMessage("");
                }}
              >
                Cancel
              </Button>
            </DialogFooter>
          </form>
          <p role="status" aria-live="polite" className={liveLine}>
            <Words>{deleteMessage}</Words>
          </p>
        </DialogContent>
      </Dialog>
    </section>
  );
}
