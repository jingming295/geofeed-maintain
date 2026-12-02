import type { PostgresLocations } from "@/infra/db/locations";
import { CatalogFailure } from "@/modules/catalog/domain/user-asn";
import {
  duplicateCityMessage,
  duplicateZipcodeMessage,
  goneMessage,
  locationDeleteGoneMessage,
  locationDeleteInvalidMessage,
  locationInvalidMessage,
} from "@/modules/catalog/messages";
import {
  parseCountryCode,
  parseListFilter,
  parseLocationId,
} from "@/modules/catalog/domain/location";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import { cookieToken, noStoreHeaders } from "@/server/identity/http";
import { boundedJson } from "@/server/identity/password-http";
import { failureResponse, originMessage } from "./http";

// One 400 copy covers both surfaces: a hierarchy failure and a malformed code
// are the same "check the input" remediation for the caller. `not_found` keeps
// the shared catalog wording so a foreign and an unknown city are identical.
// An add of an entry already in the owner's list is a 409 per kind.
const locationMessages: Partial<Record<CatalogFailure["code"], string>> = {
  invalid_request: locationInvalidMessage,
  not_found: goneMessage,
  duplicate_city: duplicateCityMessage,
  duplicate_zipcode: duplicateZipcodeMessage,
};

// A refused delete carries its own counted sentence, so `conflict` needs no copy.
const locationDeleteMessages: Partial<Record<CatalogFailure["code"], string>> =
  {
    invalid_request: locationDeleteInvalidMessage,
    not_found: locationDeleteGoneMessage,
  };

// The country filter is the only accepted query; a missing, repeated or unknown
// parameter is a client error instead of an unbounded dictionary read.
function countryQuery(url: URL): string {
  for (const key of url.searchParams.keys())
    if (key !== "country") throw new CatalogFailure("invalid_request");
  const values = url.searchParams.getAll("country");
  if (values.length !== 1) throw new CatalogFailure("invalid_request");
  return parseCountryCode(values[0]);
}

// Dependency injection is server-side composition, never request input. The two
// public dictionaries are session-free reads of reference data; the manage
// surface follows the ASN/prefix ordering of Origin, then cookie, then body.
export function locationHandlers(
  dependencies: () => { locations: PostgresLocations; origin: string },
) {
  // The owner's hard delete, in the catalog write order: Origin, cookie, body,
  // path. Ownership never comes from the request: the store resolves the entry by
  // `(session account, id)`.
  async function removeEntry(
    request: Request,
    idParam: string,
    message: string,
    remove: (
      locations: PostgresLocations,
      token: string,
      id: string,
      body: Record<string, unknown>,
    ) => Promise<Record<string, string>>,
  ): Promise<Response> {
    try {
      const { locations, origin } = dependencies();
      if (request.headers.get("origin") !== origin)
        return Response.json(originMessage, {
          status: 403,
          headers: noStoreHeaders,
        });
      const token = cookieToken(request);
      if (!token) throw new IdentityFailure("unauthenticated");
      const body = await boundedJson(request);
      const id = parseLocationId(idParam);
      const data = await remove(locations, token, id, body);
      return Response.json(
        { code: 0, message, data },
        { headers: noStoreHeaders },
      );
    } catch (error) {
      return failureResponse(error, locationDeleteMessages);
    }
  }

  return {
    async countries(): Promise<Response> {
      try {
        const { locations } = dependencies();
        const countries = await locations.countries();
        return Response.json(
          { code: 0, message: "Countries", data: { countries } },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, locationMessages);
      }
    },
    async subdivisions(request: Request): Promise<Response> {
      try {
        const { locations } = dependencies();
        // Reference data is public; parsing before the query keeps an unknown
        // country from becoming a full table scan.
        const countryCode = countryQuery(new URL(request.url));
        const subdivisions = await locations.subdivisions(countryCode);
        return Response.json(
          { code: 0, message: "Subdivisions", data: { subdivisions } },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, locationMessages);
      }
    },
    // Reads carry no origin requirement; the cookie is the only identity source
    // and its presence precedes query parsing, so anonymous callers get 401
    // without a validation oracle.
    async cities(request: Request): Promise<Response> {
      try {
        const { locations } = dependencies();
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const cities = await locations.listCities(token);
        return Response.json(
          { code: 0, message: "Your cities", data: { cities } },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, locationMessages);
      }
    },
    async addCity(request: Request): Promise<Response> {
      try {
        const { locations, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        // Cookie presence precedes body parsing so an anonymous caller gets 401
        // without a validation oracle. Token validity is checked inside the
        // authorized transaction, after parsing.
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        const city = await locations.addCity(token, body);
        return Response.json(
          { code: 0, message: "City added.", data: { city } },
          { status: 201, headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, locationMessages);
      }
    },
    async zipcodes(request: Request): Promise<Response> {
      try {
        const { locations } = dependencies();
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const filter = parseListFilter(new URL(request.url));
        const zipcodes = await locations.listZipcodes(token, filter);
        return Response.json(
          { code: 0, message: "Your zipcodes", data: { zipcodes } },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, locationMessages);
      }
    },
    async addZipcode(request: Request): Promise<Response> {
      try {
        const { locations, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        const zipcode = await locations.addZipcode(token, body);
        return Response.json(
          { code: 0, message: "Zipcode added.", data: { zipcode } },
          { status: 201, headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, locationMessages);
      }
    },
    removeCity(request: Request, cityId: string): Promise<Response> {
      return removeEntry(
        request,
        cityId,
        "City deleted.",
        (locations, token, id, body) => locations.deleteCity(token, id, body),
      );
    },
    removeZipcode(request: Request, zipcodeId: string): Promise<Response> {
      return removeEntry(
        request,
        zipcodeId,
        "Zipcode deleted.",
        (locations, token, id, body) =>
          locations.deleteZipcode(token, id, body),
      );
    },
  };
}
