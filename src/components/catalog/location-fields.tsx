"use client";

import {
  Fragment,
  useEffect,
  useMemo,
  useState,
  type ReactElement,
} from "react";
import { noteText } from "@/components/app/page-header";
import { Label } from "@/components/ui/label";
import { SelectField } from "@/components/ui/select-field";
import { cellWords, Words } from "@/components/ui/words";
import { call, type ApiCall, type ApiResult } from "@/lib/client/api";
import {
  countryOptions,
  locationParts,
  retiredWord,
  subdivisionFieldOptions,
  type LocationPart,
} from "@/components/catalog/location-view";

// Shared by the private dictionary manager and the prefix location editor. The
// two surfaces must offer exactly the same cascade — country, then its
// subdivisions, then one of the actor's cities matching both, then one of the
// actor's zipcodes matching all three — because the API validates that same
// hierarchy and a stale or unfiltered option would only produce a 400.
//
// Epic 10 story 3: `retired` and `subdivisionRetired` say an ISO 3166 sync
// retired the code. The pickers offer only valid ones, plus a stored retired
// value while it is selected, and every list marks a retired code where it
// shows it (`location-view.ts` holds the rules).

export type CountryView = { code: string; name: string; retired: boolean };
export type SubdivisionView = { code: string; name: string; retired: boolean };
export type CityView = {
  id: string;
  name: string;
  countryCode: string;
  subdivisionCode: string | null;
  subdivisionRetired: boolean;
};
export type ZipcodeView = {
  id: string;
  code: string;
  countryCode: string;
  subdivisionCode: string | null;
  subdivisionRetired: boolean;
  cityId: string | null;
};

// The shared JSON call lives in `@/lib/client/api` (the one implementation);
// the historical exports stay here so the surfaces that grew up importing
// from this module keep working. `ApiResult.message` is optional per the lib
// version — one call shape, one place.
export { call, type ApiCall, type ApiResult };

/**
 * A row's Edit, `edit-<prefix id>` in both lists of prefixes: it gets the focus
 * of what goes from the row once pressed (Clear, the editor's Save and Cancel).
 */
export const editOf = (prefixId: string | undefined) => [
  document.getElementById(`edit-${prefixId}`),
];

// A 200 with the expected array is the only success shape; anything else is
// treated as unavailable data instead of being rendered as an empty list.
export function listed<T>(
  { status, result }: ApiCall,
  key: string,
): T[] | null {
  if (status !== 200 || result?.code !== 0) return null;
  const value = (result.data as Record<string, unknown> | undefined)?.[key];
  return Array.isArray(value) ? (value as T[]) : null;
}

// The form keeps absent values as empty strings; the API maps them to null.
export type LocationSelection = {
  countryCode: string;
  subdivisionCode: string;
  cityId: string;
  zipcodeId: string;
};

export const emptyLocation: LocationSelection = {
  countryCode: "",
  subdivisionCode: "",
  cityId: "",
  zipcodeId: "",
};

// Subdivisions are reference data for one country; the list is refetched
// whenever the selected country changes. Until the answer for the current
// country arrives the hook reports an empty, loading list, so a previous
// country's codes can never be submitted by mistake.
export function useSubdivisions(countryCode: string): {
  subdivisions: SubdivisionView[];
  loading: boolean;
  failed: boolean;
} {
  const [state, setState] = useState<{
    country: string;
    subdivisions: SubdivisionView[];
    failed: boolean;
  } | null>(null);
  useEffect(() => {
    if (!countryCode) return;
    let active = true;
    void call(
      `/api/locations/subdivisions?country=${encodeURIComponent(countryCode)}`,
    )
      .then((response) => {
        if (!active) return;
        const rows = listed<SubdivisionView>(response, "subdivisions");
        setState({
          country: countryCode,
          subdivisions: rows ?? [],
          failed: rows === null,
        });
      })
      .catch(() => {
        if (active)
          setState({ country: countryCode, subdivisions: [], failed: true });
      });
    return () => {
      active = false;
    };
  }, [countryCode]);
  if (!countryCode) return { subdivisions: [], loading: false, failed: false };
  if (state?.country !== countryCode)
    return { subdivisions: [], loading: true, failed: false };
  return {
    subdivisions: state.subdivisions,
    loading: false,
    failed: state.failed,
  };
}

/**
 * The cascade itself. Changing a level drops every value below it, so the form
 * can never hold a combination the API would reject; the option lists are
 * already narrowed to entries that match the levels above.
 */
export function LocationFields({
  id,
  countries,
  cities,
  zipcodes = null,
  value,
  onChange,
  disabled = false,
  countryRequired = false,
  withCity = true,
  withZipcode = false,
}: {
  id: string;
  countries: CountryView[] | null;
  cities: CityView[] | null;
  zipcodes?: ZipcodeView[] | null;
  value: LocationSelection;
  onChange: (next: LocationSelection) => void;
  disabled?: boolean;
  countryRequired?: boolean;
  withCity?: boolean;
  withZipcode?: boolean;
}) {
  const subdivisions = useSubdivisions(value.countryCode);
  const subdivisionsPending =
    Boolean(value.countryCode) && (subdivisions.loading || subdivisions.failed);
  const countrySelectOptions = useMemo(
    () => countryOptions(countries ?? [], value.countryCode),
    [countries, value.countryCode],
  );
  const subdivisionSelectOptions = useMemo(
    () =>
      subdivisionFieldOptions(
        subdivisions.subdivisions,
        value.subdivisionCode,
        subdivisionsPending,
      ),
    [subdivisions.subdivisions, value.subdivisionCode, subdivisionsPending],
  );
  const citySelectOptions = useMemo(
    () =>
      (cities ?? [])
        .filter(
          (city) =>
            city.countryCode === value.countryCode &&
            (city.subdivisionCode ?? "") === value.subdivisionCode,
        )
        .map((city) => ({ value: city.id, label: city.name })),
    [cities, value.countryCode, value.subdivisionCode],
  );
  // A zipcode stores its own country/subdivision/city, and the API requires the
  // submitted location to match all of them, so only exact matches are offered.
  const zipcodeSelectOptions = useMemo(
    () =>
      (zipcodes ?? [])
        .filter(
          (zipcode) =>
            zipcode.countryCode === value.countryCode &&
            (zipcode.subdivisionCode ?? "") === value.subdivisionCode &&
            (zipcode.cityId ?? "") === value.cityId,
        )
        .map((zipcode) => ({ value: zipcode.id, label: zipcode.code })),
    [zipcodes, value.countryCode, value.subdivisionCode, value.cityId],
  );

  // One shrinkable column on a phone, as the two are from sm: a long name
  // is cut in its field instead of widening the form past its card or an
  // edit row's fixed-width table.
  return (
    <div className="grid grid-cols-1 gap-x-3 gap-y-3 sm:grid-cols-2">
      <div className="space-y-1.5">
        <Label id={`${id}-country-label`} htmlFor={`${id}-country`}>
          Country or region
        </Label>
        <SelectField
          id={`${id}-country`}
          aria-labelledby={`${id}-country-label`}
          value={value.countryCode}
          disabled={disabled || countries === null}
          placeholder={
            countryRequired
              ? "Select a country or region"
              : "No country or region"
          }
          options={countrySelectOptions}
          onChange={(countryCode) =>
            // A new country invalidates everything below it, including a city
            // that belonged to the previous one.
            onChange({ ...emptyLocation, countryCode })
          }
        />
      </div>

      <div className="space-y-1.5">
        <Label id={`${id}-subdivision-label`} htmlFor={`${id}-subdivision`}>
          Subdivision
        </Label>
        <SelectField
          id={`${id}-subdivision`}
          aria-labelledby={`${id}-subdivision-label`}
          value={value.subdivisionCode}
          disabled={disabled || !value.countryCode || subdivisionsPending}
          placeholder="No subdivision"
          options={subdivisionSelectOptions}
          onChange={(subdivisionCode) =>
            onChange({ ...value, subdivisionCode, cityId: "", zipcodeId: "" })
          }
        />
        {subdivisions.failed ? (
          <p className={noteText}>
            Could not load subdivisions for this country or region. Try again.
          </p>
        ) : null}
      </div>

      {withCity ? (
        <div className="space-y-1.5">
          <Label id={`${id}-city-label`} htmlFor={`${id}-city`}>
            City (optional)
          </Label>
          <SelectField
            id={`${id}-city`}
            aria-labelledby={`${id}-city-label`}
            value={value.cityId}
            disabled={
              disabled || !value.countryCode || citySelectOptions.length === 0
            }
            placeholder="No city"
            options={citySelectOptions}
            onChange={(cityId) => onChange({ ...value, cityId, zipcodeId: "" })}
          />
        </div>
      ) : null}

      {withZipcode ? (
        <div className="space-y-1.5">
          <Label id={`${id}-zipcode-label`} htmlFor={`${id}-zipcode`}>
            Zipcode (optional)
          </Label>
          <SelectField
            id={`${id}-zipcode`}
            aria-labelledby={`${id}-zipcode-label`}
            value={value.zipcodeId}
            disabled={
              disabled || !value.countryCode || zipcodeSelectOptions.length === 0
            }
            placeholder="No zipcode"
            options={zipcodeSelectOptions}
            onChange={(zipcodeId) => onChange({ ...value, zipcodeId })}
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * The word after a code ISO 3166 no longer lists (epic 10, story 3), in
 * `ink-secondary` 12px and the text face even beside a mono code. Plain text in
 * place, so a screen reader hears "NKT retired"; never red, because a retired
 * code is a state to fix, not an error.
 */
export function RetiredMark() {
  return (
    <>
      {" "}
      <span className="font-sans text-[12px] font-normal text-muted-foreground">
        {retiredWord}
      </span>
    </>
  );
}

/**
 * A code or name as a list shows it, with its mark when it is retired. One box,
 * so in a flex row the mark follows the name by a space, not by the row's gap.
 */
export function MarkedCode({
  text,
  retired,
  className,
}: {
  text: string;
  retired: boolean;
  className?: string;
}) {
  return (
    <Words className={className}>
      {text}
      {retired ? <RetiredMark /> : null}
    </Words>
  );
}

function LocationLine({ parts }: { parts: LocationPart[] }) {
  return (
    <Words className={cellWords}>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index > 0 ? " · " : null}
          <MarkedCode text={part.text} retired={part.retired} />
        </Fragment>
      ))}
    </Words>
  );
}

/**
 * One-line form of a prefix's stored location for the list, e.g.
 * `United States · CA · Springfield · 90210`, with "retired" after a country or
 * region or a subdivision ISO 3166 no longer lists: `Hong Kong · NKT retired ·
 * Kowloon`. One box, for a cell or a flex row. Returns `null` when the prefix has
 * no country, which is the only state without a location.
 */
export function describeLocation(
  location: {
    countryCode: string | null;
    subdivisionCode: string | null;
    subdivisionRetired?: boolean;
    cityId: string | null;
    zipcodeId: string | null;
  },
  dictionaries: {
    countries: CountryView[] | null;
    cities: CityView[] | null;
    zipcodes: ZipcodeView[] | null;
  },
): ReactElement | null {
  const parts = locationParts(location, dictionaries);
  return parts ? <LocationLine parts={parts} /> : null;
}
